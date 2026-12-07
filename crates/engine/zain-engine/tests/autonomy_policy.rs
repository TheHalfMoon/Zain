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
                client: "wave-j5-autonomy-test".to_string(),
                supports_user_response: false,
                auth_token: Some(token.to_string()),
            },
        ),
    )
    .await
    .unwrap();
    let reply = recv_reply(&mut reader, 1).await;
    assert!(
        matches!(reply.event, ApiEvent::HelloOk { .. }),
        "unexpected hello reply: {:?}",
        reply.event
    );
    (reader, w)
}

#[tokio::test]
async fn autonomy_command_enforces_lane_validation_budget_and_approval_gate() {
    let temp = tempfile::tempdir().unwrap();
    let sock = temp.path().join("zain-engine-j5-autonomy.sock");
    let token = "test-j5-autonomy-token";
    let handle = spawn_engine_server(EngineConfig::new(&sock, token).unwrap())
        .await
        .unwrap();

    let (mut reader, mut w) = connect_and_hello(&sock, token).await;
    let mut next_id = 2u64;
    let mut rpc = async |req: ApiRequest| -> ApiEvent {
        let id = next_id;
        next_id += 1;
        send_client_frame(&mut w, &ClientFrame::new(id, req))
            .await
            .unwrap();
        recv_reply(&mut reader, id).await.event
    };

    let created = rpc(ApiRequest::CreateSession {
        working_dir: None,
        system_prompt: None,
    })
    .await;
    let session_id = match created {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("expected Attached, got {other:?}"),
    };

    // 1. Reject invalid max_iterations=0 fail-closed.
    let bad_plan = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "set_plan".to_string(),
            json!({
                "todos": [{ "id": "t1", "content": "Build verification", "status": "pending", "priority": "high" }],
                "max_iterations": 0
            })
            .to_string(),
        ],
    })
    .await;
    assert!(matches!(
        bad_plan,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // 2. Register valid bounded plan (max_iterations=2) and drive incomplete auto-poke until budget exhausted.
    let ok_plan = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "set_plan".to_string(),
            json!({
                "todos": [{ "id": "t1", "content": "Run host verification", "status": "pending", "priority": "high" }],
                "max_iterations": 2
            })
            .to_string(),
        ],
    })
    .await;
    match ok_plan {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["total_todos"], 1);
            assert_eq!(data["max_iterations"], 2);
        }
        other => panic!("expected RuntimeCommandResult, got {other:?}"),
    }

    let step1 = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "evaluate".to_string(),
            json!({ "assistant_text": "working...", "final_response_delivered": true }).to_string(),
        ],
    })
    .await;
    match step1 {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["action"], "continue");
            assert_eq!(data["decision_kind"], "incomplete_todos");
            assert_eq!(data["iteration"], 1);
        }
        other => panic!("expected continue step1, got {other:?}"),
    }

    let step2 = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "evaluate".to_string(),
            json!({ "assistant_text": "still working...", "final_response_delivered": true })
                .to_string(),
        ],
    })
    .await;
    match step2 {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["action"], "continue");
            assert_eq!(data["iteration"], 2);
        }
        other => panic!("expected continue step2, got {other:?}"),
    }

    let step3 = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "evaluate".to_string(),
            json!({ "assistant_text": "over budget", "final_response_delivered": true })
                .to_string(),
        ],
    })
    .await;
    match step3 {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["action"], "budget_exhausted");
        }
        other => panic!("expected budget_exhausted step3, got {other:?}"),
    }

    // 3. Complete todos, record verification, pause for Core approval, test mismatch + deny + allow.
    let updated_plan = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "set_plan".to_string(),
            json!({
                "todos": [{ "id": "t1", "content": "Run host verification", "status": "completed", "priority": "high" }],
                "max_iterations": 5
            })
            .to_string(),
        ],
    })
    .await;
    assert!(matches!(
        updated_plan,
        ApiEvent::RuntimeCommandResult { .. }
    ));

    let verified = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "record_verification".to_string(),
            json!({ "passed": true, "summary": "cargo test 117/117" }).to_string(),
        ],
    })
    .await;
    match verified {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["verification_passed"], true);
        }
        other => panic!("expected RuntimeCommandResult, got {other:?}"),
    }

    let paused = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "gate_approval".to_string(),
            json!({ "action": "pause", "approval_id": "core-chal-1" }).to_string(),
        ],
    })
    .await;
    match paused {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["paused_for_approval"], true);
            assert_eq!(data["pending_approval_id"], "core-chal-1");
        }
        other => panic!("expected paused result, got {other:?}"),
    }

    // Mismatched challenge id fails closed.
    let mismatch = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "gate_approval".to_string(),
            json!({ "action": "resolve", "approval_id": "wrong-id", "approved": true }).to_string(),
        ],
    })
    .await;
    assert!(matches!(
        mismatch,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ..
        }
    ));

    // Deny resolves paused state with approval_granted=false.
    let denied = rpc(ApiRequest::RuntimeCommand {
        session_id: session_id.clone(),
        command: RuntimeCommand::Autonomy,
        args: vec![
            "gate_approval".to_string(),
            json!({ "action": "resolve", "approval_id": "core-chal-1", "approved": false })
                .to_string(),
        ],
    })
    .await;
    match denied {
        ApiEvent::RuntimeCommandResult { data, .. } => {
            assert_eq!(data["resumed"], false);
            assert_eq!(data["approval_granted"], false);
        }
        other => panic!("expected denied result, got {other:?}"),
    }

    drop(w);
    handle.shutdown().await;
}
