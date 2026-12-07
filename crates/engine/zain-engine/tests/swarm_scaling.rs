#![deny(unsafe_code)]

use serde_json::{Value, json};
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
                client: "swarm-test/0.1".into(),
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

async fn run_swarm_cmd(
    reader: &mut BufReader<tokio::io::ReadHalf<Stream>>,
    writer: &mut tokio::io::WriteHalf<Stream>,
    id: u64,
    session_id: &str,
    subcommand: &str,
    payload: Option<Value>,
) -> ApiEvent {
    let mut args = vec![subcommand.to_string()];
    if let Some(val) = payload {
        args.push(val.to_string());
    }
    send_client_frame(
        writer,
        &ClientFrame::new(
            id,
            ApiRequest::RuntimeCommand {
                session_id: session_id.to_string(),
                command: RuntimeCommand::Swarm,
                args,
            },
        ),
    )
    .await
    .unwrap();
    recv_reply(reader, id).await.event
}

#[tokio::test]
async fn swarm_dag_validation_file_scope_serialization_and_advisory_failover() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("swarm-dag.sock");
    let cfg = EngineConfig::new(&sock, "swarm-secret-token").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let (mut reader, mut writer) = connect_and_hello(&sock, "swarm-secret-token").await;

    // Create coordinator session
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
    let coord_id = match recv_reply(&mut reader, 2).await.event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("expected Attached, got {other:?}"),
    };

    // 1. Reject dependency cycle (a -> b -> a)
    let cyc_event = run_swarm_cmd(
        &mut reader,
        &mut writer,
        3,
        &coord_id,
        "plan",
        Some(json!({
            "items": [
                { "id": "a", "content": "A", "blocked_by": ["b"], "file_scope": ["src/a.rs"] },
                { "id": "b", "content": "B", "blocked_by": ["a"], "file_scope": ["src/b.rs"] }
            ]
        })),
    )
    .await;
    assert!(matches!(
        cyc_event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // 2. Reject missing/dangling dependency
    let missing_event = run_swarm_cmd(
        &mut reader,
        &mut writer,
        4,
        &coord_id,
        "plan",
        Some(json!({
            "items": [
                { "id": "a", "content": "A", "blocked_by": ["nonexistent"], "file_scope": ["src/a.rs"] }
            ]
        })),
    )
    .await;
    assert!(matches!(
        missing_event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // 3. Valid DAG with overlapping file_scope on t1 and t2, disjoint t3, plus t4 blocked_by t1
    let plan_event = run_swarm_cmd(
        &mut reader,
        &mut writer,
        5,
        &coord_id,
        "plan",
        Some(json!({
            "items": [
                { "id": "t1", "content": "Edit auth login", "priority": "high", "file_scope": ["src/auth/login.ts"] },
                { "id": "t2", "content": "Edit auth dir", "priority": "normal", "file_scope": ["src/auth"] },
                { "id": "t3", "content": "Edit UI panel", "priority": "normal", "file_scope": ["src/ui/panel.ts"] },
                { "id": "t4", "content": "Post-login test", "priority": "normal", "file_scope": ["tests/auth.test.ts"], "blocked_by": ["t1"] }
            ]
        })),
    )
    .await;
    let ApiEvent::RuntimeCommandResult { data, .. } = plan_event else {
        panic!("expected RuntimeCommandResult, got {plan_event:?}");
    };
    let disp = data["dispatchable_ids"].as_array().unwrap();
    let def = data["conflict_deferred_ids"].as_array().unwrap();
    assert_eq!(disp, &vec![json!("t1"), json!("t3")]);
    assert_eq!(def, &vec![json!("t2")]);

    // Spawn t1 and disjoint t3 concurrently
    let s1 = run_swarm_cmd(
        &mut reader,
        &mut writer,
        6,
        &coord_id,
        "spawn",
        Some(json!({ "task_id": "t1" })),
    )
    .await;
    assert!(matches!(s1, ApiEvent::RuntimeCommandResult { .. }));

    let s3 = run_swarm_cmd(
        &mut reader,
        &mut writer,
        7,
        &coord_id,
        "spawn",
        Some(json!({ "task_id": "t3" })),
    )
    .await;
    assert!(matches!(s3, ApiEvent::RuntimeCommandResult { .. }));

    // Attempting to spawn overlapping t2 OR blocked t4 must fail WITHOUT leaking sessions
    let s2_fail = run_swarm_cmd(
        &mut reader,
        &mut writer,
        8,
        &coord_id,
        "spawn",
        Some(json!({ "task_id": "t2" })),
    )
    .await;
    assert!(matches!(
        s2_fail,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    let s4_fail = run_swarm_cmd(
        &mut reader,
        &mut writer,
        9,
        &coord_id,
        "spawn",
        Some(json!({ "task_id": "t4" })),
    )
    .await;
    assert!(matches!(
        s4_fail,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // Confirm session count stayed 3 (1 coordinator + 2 workers, zero leaked orphans)
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            10,
            ApiRequest::ListSessions {
                include_archived: true,
                limit: None,
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::Sessions { sessions } = recv_reply(&mut reader, 10).await.event else {
        panic!("expected Sessions");
    };
    assert_eq!(sessions.len(), 3);

    // Complete t1 -> unlocks both t2 and t4
    let comp = run_swarm_cmd(
        &mut reader,
        &mut writer,
        11,
        &coord_id,
        "complete",
        Some(json!({ "task_id": "t1", "status": "completed", "report": "done" })),
    )
    .await;
    let ApiEvent::RuntimeCommandResult { data: cdata, .. } = comp else {
        panic!("expected complete result");
    };
    assert_eq!(
        cdata["dispatchable_ids"].as_array().unwrap(),
        &vec![json!("t2"), json!("t4")]
    );

    // Now t2 can spawn cleanly
    let s2_ok = run_swarm_cmd(
        &mut reader,
        &mut writer,
        12,
        &coord_id,
        "spawn",
        Some(json!({ "task_id": "t2" })),
    )
    .await;
    assert!(matches!(s2_ok, ApiEvent::RuntimeCommandResult { .. }));

    // 4. Advisory failover recommendation through RuntimeCommand::Swarm
    let failover_ev = run_swarm_cmd(
        &mut reader,
        &mut writer,
        13,
        &coord_id,
        "failover_recommend",
        Some(json!({
            "error_message": "Anthropic API error (401 Unauthorized): invalid x-api-key",
            "current_model": "claude-sonnet-4-5",
            "current_provider": "Anthropic",
            "current_api_method": "anthropic-api-key",
            "retry_after_header": "15",
            "candidates": [
                {
                    "route_id": "hosted:claude-api-opus",
                    "model": "claude-opus-4-6",
                    "provider": "Anthropic",
                    "api_method": "anthropic-api-key",
                    "available": true,
                    "detail": ""
                },
                {
                    "route_id": "hosted:claude-oauth-sonnet",
                    "model": "claude-opus-5-5",
                    "provider": "Anthropic",
                    "api_method": "claude-oauth",
                    "available": true,
                    "detail": ""
                },
                {
                    "route_id": "hosted:openai-oauth-gpt",
                    "model": "gpt-5.4",
                    "provider": "OpenAI",
                    "api_method": "openai-oauth",
                    "available": true,
                    "detail": ""
                }
            ]
        })),
    )
    .await;
    let ApiEvent::RuntimeCommandResult { data: fdata, .. } = failover_ev else {
        panic!("expected failover RuntimeCommandResult, got {failover_ev:?}");
    };
    assert_eq!(fdata["advisory_only"], json!(true));
    assert_eq!(fdata["credential_failure"], json!(true));
    assert_eq!(fdata["retry_after_secs"], json!(15));
    assert_eq!(fdata["recommended_route_id"], json!("hosted:claude-oauth-sonnet"));

    drop(writer);
    drop(reader);
    handle.shutdown().await;
}

#[tokio::test]
async fn spawns_100_isolated_workers_with_no_cross_session_leakage_and_enforces_cap() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("swarm-100.sock");
    let cfg = EngineConfig::new(&sock, "scale-secret-token").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let (mut reader, mut writer) = connect_and_hello(&sock, "scale-secret-token").await;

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
    let coord_id = match recv_reply(&mut reader, 2).await.event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("expected Attached, got {other:?}"),
    };

    let mut req_id = 10u64;
    let mut worker_ids = Vec::with_capacity(100);
    for i in 0..100 {
        let ev = run_swarm_cmd(
            &mut reader,
            &mut writer,
            req_id,
            &coord_id,
            "spawn",
            Some(json!({ "label": format!("worker-{i:03}") })),
        )
        .await;
        req_id += 1;
        let ApiEvent::RuntimeCommandResult { data, .. } = ev else {
            panic!("failed spawning worker {i}: {ev:?}");
        };
        let wid = data["worker_session_id"].as_str().unwrap().to_string();
        assert_eq!(data["parent_session_id"].as_str(), Some(coord_id.as_str()));

        send_client_frame(
            &mut writer,
            &ClientFrame::new(
                req_id,
                ApiRequest::SendMessage {
                    session_id: wid.clone(),
                    content: format!("isolated-secret-marker-{i:03}"),
                    images: Vec::new(),
                    system_reminder: None,
                    no_reply: true,
                },
            ),
        )
        .await
        .unwrap();
        let msg_reply = recv_reply(&mut reader, req_id).await;
        assert!(matches!(msg_reply.event, ApiEvent::Ok));
        req_id += 1;

        worker_ids.push(wid);
    }

    // Worker #101 must fail closed at MAX_CONCURRENT_WORKERS=100
    let cap_ev = run_swarm_cmd(
        &mut reader,
        &mut writer,
        req_id,
        &coord_id,
        "spawn",
        Some(json!({ "label": "worker-101-overflow" })),
    )
    .await;
    req_id += 1;
    assert!(matches!(
        cap_ev,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // Verify isolation between worker 0 and worker 99 transcripts
    for (idx, wid) in [(0usize, &worker_ids[0]), (99usize, &worker_ids[99])] {
        send_client_frame(
            &mut writer,
            &ClientFrame::new(
                req_id,
                ApiRequest::GetHistory {
                    session_id: wid.clone(),
                },
            ),
        )
        .await
        .unwrap();
        let ApiEvent::History { messages, .. } = recv_reply(&mut reader, req_id).await.event else {
            panic!("expected History");
        };
        req_id += 1;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, format!("isolated-secret-marker-{idx:03}"));
    }

    // Verify Agents command lists all 100 workers + child_sessions
    send_client_frame(
        &mut writer,
        &ClientFrame::new(
            req_id,
            ApiRequest::RuntimeCommand {
                session_id: coord_id.clone(),
                command: RuntimeCommand::Agents,
                args: Vec::new(),
            },
        ),
    )
    .await
    .unwrap();
    let ApiEvent::RuntimeCommandResult { data, .. } = recv_reply(&mut reader, req_id).await.event
    else {
        panic!("expected Agents result");
    };
    assert_eq!(data["workers"].as_array().unwrap().len(), 100);
    assert_eq!(data["child_sessions"].as_array().unwrap().len(), 100);

    drop(writer);
    drop(reader);
    handle.shutdown().await;
}
