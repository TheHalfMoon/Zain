#![deny(unsafe_code)]

use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use zain_engine::{EngineConfig, spawn_engine_server};
use zain_harness_api::{
    API_VERSION_MAJOR, ApiEvent, ApiRequest, ClientFrame, ErrorCode, ServerFrame,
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

async fn recv_server_frame<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
) -> std::io::Result<Option<ServerFrame>> {
    let mut line = String::new();
    let n = reader.read_line(&mut line).await?;
    if n == 0 {
        return Ok(None);
    }
    let parsed: ServerFrame = serde_json::from_str(line.trim()).unwrap();
    Ok(Some(parsed))
}

#[tokio::test]
async fn rejects_unauthenticated_and_non_hello_connections_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("auth-test.sock");
    let cfg = EngineConfig::new(&sock, "expected-secret-token").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    // Case 1: Ping before Hello -> rejected and closed.
    {
        let stream = Stream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        send_client_frame(&mut w, &ClientFrame::new(1, ApiRequest::Ping))
            .await
            .unwrap();
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert_eq!(reply.reply_to, Some(1));
        assert!(matches!(
            reply.event,
            ApiEvent::Error {
                code: ErrorCode::InvalidRequest,
                ..
            }
        ));
        assert!(recv_server_frame(&mut reader).await.unwrap().is_none());
    }

    // Case 2: Hello without token -> rejected and closed.
    {
        let stream = Stream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        send_client_frame(
            &mut w,
            &ClientFrame::new(
                2,
                ApiRequest::Hello {
                    min_version: API_VERSION_MAJOR,
                    max_version: API_VERSION_MAJOR,
                    client: "bad/0.1".into(),
                    supports_user_response: false,
                    auth_token: None,
                },
            ),
        )
        .await
        .unwrap();
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert!(matches!(reply.event, ApiEvent::Error { .. }));
        assert!(recv_server_frame(&mut reader).await.unwrap().is_none());
    }

    // Case 3: Hello with wrong token -> rejected and closed.
    {
        let stream = Stream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        send_client_frame(
            &mut w,
            &ClientFrame::new(
                3,
                ApiRequest::Hello {
                    min_version: API_VERSION_MAJOR,
                    max_version: API_VERSION_MAJOR,
                    client: "wrong/0.1".into(),
                    supports_user_response: false,
                    auth_token: Some("wrong-secret-token".into()),
                },
            ),
        )
        .await
        .unwrap();
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert!(matches!(reply.event, ApiEvent::Error { .. }));
        assert!(recv_server_frame(&mut reader).await.unwrap().is_none());
    }

    // Case 4: Valid token succeeds after rejected clients.
    {
        let stream = Stream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        send_client_frame(
            &mut w,
            &ClientFrame::new(
                4,
                ApiRequest::Hello {
                    min_version: API_VERSION_MAJOR,
                    max_version: API_VERSION_MAJOR,
                    client: "good/0.1".into(),
                    supports_user_response: false,
                    auth_token: Some("expected-secret-token".into()),
                },
            ),
        )
        .await
        .unwrap();
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert!(matches!(reply.event, ApiEvent::HelloOk { .. }));
    }

    handle.shutdown().await;
}

#[tokio::test]
async fn rejects_oversized_frame_without_breaking_healthy_clients() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("limit-test.sock");
    let cfg = EngineConfig::new(&sock, "limit-secret")
        .unwrap()
        .with_max_frame_bytes(4096);
    let handle = spawn_engine_server(cfg).await.unwrap();

    // Send oversized >4096 byte line as unauthenticated client.
    {
        let stream = Stream::connect(&sock).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        let mut payload = vec![b'a'; 5000];
        payload.push(b'\n');
        let _ = w.write_all(&payload).await;
        let _ = w.flush().await;
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert!(matches!(reply.event, ApiEvent::Error { .. }));
        assert!(recv_server_frame(&mut reader).await.unwrap().is_none());
    }

    // Subsequent healthy client still works.
    let stream = Stream::connect(&sock).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "healthy/0.1".into(),
                supports_user_response: false,
                auth_token: Some("limit-secret".into()),
            },
        ),
    )
    .await
    .unwrap();
    let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
    assert!(matches!(reply.event, ApiEvent::HelloOk { .. }));

    handle.shutdown().await;
}

#[tokio::test]
async fn multi_session_isolation_host_mediated_tool_and_cancel() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("mediation-test.sock");
    let cfg = EngineConfig::new(&sock, "med-secret").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let stream = Stream::connect(&sock).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "host/0.1".into(),
                supports_user_response: false,
                auth_token: Some("med-secret".into()),
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_server_frame(&mut reader).await.unwrap().unwrap().event,
        ApiEvent::HelloOk { .. }
    ));

    // Create two isolated sessions.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            2,
            ApiRequest::CreateSession {
                working_dir: Some(dir.path().to_string_lossy().into_owned()),
                system_prompt: None,
            },
        ),
    )
    .await
    .unwrap();
    let sess_a = match recv_server_frame(&mut reader).await.unwrap().unwrap().event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("unexpected event: {other:?}"),
    };

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            3,
            ApiRequest::CreateSession {
                working_dir: Some(dir.path().to_string_lossy().into_owned()),
                system_prompt: None,
            },
        ),
    )
    .await
    .unwrap();
    let sess_b = match recv_server_frame(&mut reader).await.unwrap().unwrap().event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("unexpected event: {other:?}"),
    };
    assert_ne!(sess_a, sess_b);

    // Trigger an exec tool directive on session A with a catastrophic command.
    // Engine must NOT execute it directly; instead it emits ToolCall with advisory risk.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            4,
            ApiRequest::SendMessage {
                session_id: sess_a.clone(),
                content: r#"/tool exec {"command":"rm -rf /"}"#.into(),
                system_reminder: None,
                images: vec![],
                no_reply: false,
            },
        ),
    )
    .await
    .unwrap();

    let mut seen_call_id = None;
    for _ in 0..10 {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if let ApiEvent::ToolCall {
            session_id,
            call_id,
            name,
            input,
        } = frame.event
        {
            assert_eq!(session_id, sess_a);
            assert_eq!(name, "exec");
            assert_eq!(input["_zain_advisory_risk"]["level"], "catastrophic");
            assert_eq!(input["_zain_advisory_risk"]["advisory_only"], true);
            seen_call_id = Some(call_id);
            break;
        }
    }
    let call_id = seen_call_id.expect("expected ToolCall event");

    // Deny the tool from host side via ToolResult.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            5,
            ApiRequest::ToolResult {
                session_id: sess_a.clone(),
                call_id,
                output: String::new(),
                error: Some("core_denied: catastrophic blocked".into()),
            },
        ),
    )
    .await
    .unwrap();

    // Wait for TurnDone on session A.
    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if matches!(frame.event, ApiEvent::TurnDone { ref session_id, .. } if session_id == &sess_a)
        {
            break;
        }
    }

    // Trigger a pending tool on session A and cancel it without disturbing session B.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            6,
            ApiRequest::SendMessage {
                session_id: sess_a.clone(),
                content: r#"/tool fs_write {"path":"blocked.txt","content":"never"}"#.into(),
                system_reminder: None,
                images: vec![],
                no_reply: false,
            },
        ),
    )
    .await
    .unwrap();
    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if matches!(frame.event, ApiEvent::ToolCall { ref session_id, .. } if session_id == &sess_a)
        {
            break;
        }
    }

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            7,
            ApiRequest::Cancel {
                session_id: sess_a.clone(),
            },
        ),
    )
    .await
    .unwrap();

    let mut saw_stopped = false;
    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if matches!(frame.event, ApiEvent::TurnStopped { ref session_id, .. } if session_id == &sess_a)
        {
            saw_stopped = true;
        }
        if matches!(frame.event, ApiEvent::TurnDone { ref session_id, .. } if session_id == &sess_a)
        {
            break;
        }
    }
    assert!(saw_stopped);
    assert!(!dir.path().join("blocked.txt").exists());

    // Session B remains responsive.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            8,
            ApiRequest::SendMessage {
                session_id: sess_b.clone(),
                content: "hello b".into(),
                system_reminder: None,
                images: vec![],
                no_reply: false,
            },
        ),
    )
    .await
    .unwrap();
    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if matches!(frame.event, ApiEvent::TurnDone { ref session_id, .. } if session_id == &sess_b)
        {
            break;
        }
    }

    handle.shutdown().await;
}

#[tokio::test]
async fn named_pipe_1000_ndjson_round_trips_benchmark() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("bench-test.sock");
    let cfg = EngineConfig::new(&sock, "bench-secret").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let stream = Stream::connect(&sock).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "bench/0.1".into(),
                supports_user_response: false,
                auth_token: Some("bench-secret".into()),
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_server_frame(&mut reader).await.unwrap().unwrap().event,
        ApiEvent::HelloOk { .. }
    ));

    let started = Instant::now();
    for seq in 2_u64..1002_u64 {
        send_client_frame(&mut w, &ClientFrame::new(seq, ApiRequest::Ping))
            .await
            .unwrap();
        let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
        assert_eq!(reply.reply_to, Some(seq));
        assert!(matches!(reply.event, ApiEvent::Pong));
    }
    let elapsed = started.elapsed();
    eprintln!(
        "RUST_PIPE_BENCH_1000_PINGS: total_ms={:.2} avg_us={:.2}",
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_secs_f64() * 1_000_000.0 / 1000.0
    );
    let ceiling = if cfg!(debug_assertions) {
        Duration::from_secs(10)
    } else {
        Duration::from_secs(2)
    };
    assert!(
        elapsed < ceiling,
        "1000 local IPC round-trips unexpectedly slow: {elapsed:?}"
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn binary_cold_start_and_stdin_watchdog_clean_exit() {
    use std::io::BufRead;
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("bin-cold-start.sock");
    let exe = env!("CARGO_BIN_EXE_zain-engine");
    let token = "cold-start-binary-secret";

    let started = Instant::now();
    let mut child = Command::new(exe)
        .arg("--socket")
        .arg(&sock)
        .arg("--stdin-watchdog")
        .env("ZAIN_ENGINE_AUTH_TOKEN", token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn zain-engine binary");

    let stdout = child.stdout.take().expect("piped stdout");
    let mut stdout_reader = std::io::BufReader::new(stdout);
    let mut ready_line = String::new();
    stdout_reader
        .read_line(&mut ready_line)
        .expect("read ready JSON line");
    assert!(
        ready_line.contains("\"ready\":true"),
        "unexpected ready output: {ready_line}"
    );
    assert!(
        !ready_line.contains(token),
        "ready line must never leak auth_token"
    );

    let stream = Stream::connect(&sock).await.expect("connect to binary");
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "cold-start-probe/0.1".into(),
                supports_user_response: false,
                auth_token: Some(token.into()),
            },
        ),
    )
    .await
    .unwrap();
    let hello_ok = recv_server_frame(&mut reader).await.unwrap().unwrap();
    assert!(matches!(hello_ok.event, ApiEvent::HelloOk { .. }));

    send_client_frame(&mut w, &ClientFrame::new(2, ApiRequest::Ping))
        .await
        .unwrap();
    let pong = recv_server_frame(&mut reader).await.unwrap().unwrap();
    assert!(matches!(pong.event, ApiEvent::Pong));

    let cold_start_ms = started.elapsed().as_secs_f64() * 1000.0;
    eprintln!("RUST_BINARY_COLD_START_MS={cold_start_ms:.2}");

    drop(w);
    drop(reader);
    drop(child.stdin.take());
    let status = child.wait().expect("wait stdin-watchdog exit");
    assert_eq!(status.code(), Some(0), "stdin-watchdog did not exit 0: {status}");
}

#[tokio::test]
async fn closes_idle_unauthenticated_connection_after_auth_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("auth-timeout-test.sock");
    let cfg = EngineConfig::new(&sock, "timeout-secret")
        .unwrap()
        .with_auth_timeout(Duration::from_millis(80));
    let handle = spawn_engine_server(cfg).await.unwrap();

    let stream = Stream::connect(&sock).await.unwrap();
    let (r, _w) = stream.into_split();
    let mut reader = BufReader::new(r);

    let reply = recv_server_frame(&mut reader).await.unwrap().unwrap();
    assert!(matches!(
        reply.event,
        ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            ref message
        } if message.contains("timeout")
    ));
    assert!(recv_server_frame(&mut reader).await.unwrap().is_none());

    handle.shutdown().await;
}

#[tokio::test]
async fn rejects_concurrent_send_message_on_same_session() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("concurrent-turn-test.sock");
    let cfg = EngineConfig::new(&sock, "turn-secret").unwrap();
    let handle = spawn_engine_server(cfg).await.unwrap();

    let stream = Stream::connect(&sock).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            1,
            ApiRequest::Hello {
                min_version: API_VERSION_MAJOR,
                max_version: API_VERSION_MAJOR,
                client: "conc/0.1".into(),
                supports_user_response: false,
                auth_token: Some("turn-secret".into()),
            },
        ),
    )
    .await
    .unwrap();
    assert!(matches!(
        recv_server_frame(&mut reader).await.unwrap().unwrap().event,
        ApiEvent::HelloOk { .. }
    ));

    send_client_frame(
        &mut w,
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
    let sid = match recv_server_frame(&mut reader).await.unwrap().unwrap().event {
        ApiEvent::Attached { session } => session.session_id,
        other => panic!("unexpected event: {other:?}"),
    };

    // Start first turn that blocks waiting on ToolCall.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            3,
            ApiRequest::SendMessage {
                session_id: sid.clone(),
                content: r#"/tool fs_read {"path":"a.txt"}"#.into(),
                system_reminder: None,
                images: vec![],
                no_reply: false,
            },
        ),
    )
    .await
    .unwrap();

    let mut call_id = None;
    for _ in 0..8 {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if let ApiEvent::ToolCall { call_id: cid, .. } = frame.event {
            call_id = Some(cid);
            break;
        }
    }
    let cid = call_id.expect("expected ToolCall");

    // Second concurrent SendMessage on same session must be rejected fail-closed.
    send_client_frame(
        &mut w,
        &ClientFrame::new(
            4,
            ApiRequest::SendMessage {
                session_id: sid.clone(),
                content: "concurrent second message".into(),
                system_reminder: None,
                images: vec![],
                no_reply: false,
            },
        ),
    )
    .await
    .unwrap();

    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if frame.reply_to == Some(4) {
            assert!(matches!(
                frame.event,
                ApiEvent::Error {
                    code: ErrorCode::InvalidRequest,
                    ..
                }
            ));
            break;
        }
    }

    send_client_frame(
        &mut w,
        &ClientFrame::new(
            5,
            ApiRequest::ToolResult {
                session_id: sid.clone(),
                call_id: cid,
                output: "done".into(),
                error: None,
            },
        ),
    )
    .await
    .unwrap();

    loop {
        let frame = recv_server_frame(&mut reader).await.unwrap().unwrap();
        if matches!(frame.event, ApiEvent::TurnDone { ref session_id, .. } if session_id == &sid) {
            break;
        }
    }

    handle.shutdown().await;
}
