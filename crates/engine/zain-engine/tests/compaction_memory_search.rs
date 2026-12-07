#![deny(unsafe_code)]

use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use zain_engine::{EngineConfig, spawn_engine_server};
use zain_harness_api::{
    API_VERSION_MAJOR, ApiEvent, ApiRequest, ClientFrame, ErrorCode, RuntimeCommand, ServerFrame,
};
use zain_transport::Stream;

async fn send_client_frame<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &ClientFrame,
) -> std::io::Result<()> {
    let mut line = serde_json::to_string(frame).unwrap();
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

async fn recv_reply<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    id: u64,
) -> ServerFrame {
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected EOF waiting for reply id={id}");
        let parsed: ServerFrame = serde_json::from_str(line.trim()).unwrap();
        if parsed.reply_to == Some(id) {
            return parsed;
        }
    }
}

async fn connect_and_hello(
    sock: &std::path::Path,
    token: &str,
) -> (
    BufReader<tokio::io::ReadHalf<Stream>>,
    tokio::io::WriteHalf<Stream>,
) {
    let stream = Stream::connect(sock).await.unwrap();
    let (r, mut w) = tokio::io::split(stream);
    let mut reader = BufReader::new(r);
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "wave-j4-test/0.1".into(),
                supports_user_response: false,
                auth_token: Some(token.to_string()),
            },
        ),
    )
    .await
    .unwrap();
    let reply = recv_reply(&mut reader, 1).await;
    assert!(matches!(reply.event, ApiEvent::HelloOk { .. }));
    (reader, w)
}

#[tokio::test]
async fn compaction_preserves_anchors_and_supports_context_cap_and_fuzzy_memory_commands() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("wave-j4.sock");
    let cfg = EngineConfig::new(&sock, "j4-secret-token").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let (mut reader, mut writer) = connect_and_hello(&sock, "j4-secret-token").await;

    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            2,
            ApiRequest::CreateSession {
                working_dir: None,
                system_prompt: None,
            },
        ),
    )
    .await
    .unwrap();
    let session_id = match recv_reply(&mut reader, 2).await.event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("expected Attached, got {other:?}"),
    };

    // Built-in tools include H-04 search_text and find_files
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            3,
            ApiRequest::ListTools {
                session_id: session_id.clone(),
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::Tools { tools, .. } = recv_reply(&mut reader, 3).await.event else {
        panic!("expected Tools");
    };
    let tool_names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
    assert!(tool_names.contains(&"search_text"));
    assert!(tool_names.contains(&"find_files"));

    // Populate ~128k tokens (~512 KB) with early non-evictable CoreEffect & PlanInvariant anchors
    let padding = "token ".repeat(515);
    let mut req_id = 10u64;
    for i in 0..170 {
        let content = if i == 0 {
            "[CORE_EFFECT] dispatch_id=disp-j4-1 fencing_epoch=7\n[PLAN_INVARIANT] keep-confinement"
                .to_string()
        } else {
            format!("step-{i}: edit src/auth/token_{i}.rs {padding}")
        };
        send_client_frame(
            &mut writer,
            &ClientFrame::new(
                req_id,
                ApiRequest::SendMessage {
                    session_id: session_id.clone(),
                    content,
                    images: Vec::new(),
                    system_reminder: None,
                    no_reply: true,
                },
            ),
        )
        .await
        .unwrap();
        assert!(matches!(recv_reply(&mut reader, req_id).await.event, ApiEvent::Ok));
        req_id += 1;
    }

    // Set context cap and verify ContextCapChanged event
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::SetContextCap {
                session_id: session_id.clone(),
                max_context_tokens: Some(128_000),
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::ContextCapChanged {
        effective_budget, ..
    } = recv_reply(&mut reader, req_id).await.event
    else {
        panic!("expected ContextCapChanged");
    };
    assert_eq!(effective_budget, 128_000);
    req_id += 1;

    // Compact via RuntimeCommand::Context ["compact", ...]
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Context,
                args: vec!["compact".to_string(), json!({ "keep_recent": 6 }).to_string()],
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::RuntimeCommandResult { data, .. } = recv_reply(&mut reader, req_id).await.event
    else {
        panic!("expected RuntimeCommandResult for compact");
    };
    req_id += 1;
    assert_eq!(data["compacted"], json!(true));
    assert!(data["tokens_before"].as_u64().unwrap() >= 120_000);
    assert!(
        data["tokens_after"].as_u64().unwrap() < data["tokens_before"].as_u64().unwrap() / 2
    );
    assert_eq!(data["preserved_anchors"], json!(2));
    let duration_ms = data["duration_ms"].as_f64().unwrap();
    if cfg!(not(debug_assertions)) {
        assert!(duration_ms < 25.0, "release compaction took {duration_ms} ms");
    }

    // Verify GetHistory preserved both anchors verbatim
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::GetHistory {
                session_id: session_id.clone(),
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::History { messages, .. } = recv_reply(&mut reader, req_id).await.event else {
        panic!("expected History");
    };
    req_id += 1;
    assert!(
        messages[0]
            .content
            .contains("[CORE_EFFECT] dispatch_id=disp-j4-1 fencing_epoch=7")
    );
    assert!(messages[0].content.contains("[PLAN_INVARIANT] keep-confinement"));

    // Verify fuzzy_rank over IPC
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Context,
                args: vec![
                    "fuzzy_rank".to_string(),
                    json!({
                        "query": "ntvEngnSrv",
                        "limit": 5,
                        "candidates": [
                            { "id": "a", "text": "SettingsView.tsx" },
                            { "id": "b", "text": "NativeEngineService.ts" }
                        ]
                    })
                    .to_string(),
                ],
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::RuntimeCommandResult { data: fdata, .. } =
        recv_reply(&mut reader, req_id).await.event
    else {
        panic!("expected fuzzy_rank RuntimeCommandResult");
    };
    req_id += 1;
    assert_eq!(fdata["hits"][0]["id"], json!("b"));

    // Reject empty/oversized fuzzy_rank and negative keep_recent fail-closed
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Context,
                args: vec![
                    "fuzzy_rank".to_string(),
                    json!({ "query": "   ", "candidates": [] }).to_string(),
                ],
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_reply(&mut reader, req_id).await.event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));
    req_id += 1;

    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Context,
                args: vec!["compact".to_string(), json!({ "keep_recent": -1 }).to_string()],
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_reply(&mut reader, req_id).await.event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));
    req_id += 1;

    // Verify Memory normalize over IPC + fail-closed empty content
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Memory,
                args: vec![
                    "normalize".to_string(),
                    json!({
                        "content": "Prefer Core mediation",
                        "category": "preference",
                        "trust": "high",
                        "tags": ["Core", "core"]
                    })
                    .to_string(),
                ],
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::RuntimeCommandResult { data: mdata, .. } =
        recv_reply(&mut reader, req_id).await.event
    else {
        panic!("expected memory normalize RuntimeCommandResult");
    };
    req_id += 1;
    assert_eq!(mdata["tags"], json!(["core"]));

    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.clone(),
                command: RuntimeCommand::Memory,
                args: vec![
                    "normalize".to_string(),
                    json!({ "content": "   " }).to_string(),
                ],
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_reply(&mut reader, req_id).await.event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    drop(writer);
    drop(reader);
    handle.shutdown().await;
}
