use crate::auth::constant_time_eq;
use crate::config::EngineConfig;
use crate::state::EngineState;
use std::io;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};
use zain_harness_api::{API_VERSION_MAJOR, ApiEvent, ApiRequest, ClientFrame, ErrorCode, ServerFrame};
use zain_transport::{Listener, Stream};

pub struct EngineHandle {
    pub endpoint: String,
    shutdown_tx: watch::Sender<bool>,
    join_handle: tokio::task::JoinHandle<()>,
}

impl EngineHandle {
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.join_handle.await;
    }
}

fn unknown_session_error(session_id: &str) -> ApiEvent {
    ApiEvent::Error {
        code: ErrorCode::UnknownSession,
        message: format!("unknown session: {session_id}"),
    }
}

pub async fn spawn_engine_server(config: EngineConfig) -> io::Result<EngineHandle> {
    if let Some(parent) = config.socket_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    {
        zain_transport::remove_socket(&config.socket_path);
    }
    let endpoint = compute_endpoint_label(&config)?;
    let listener = Listener::bind(&config.socket_path)?;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let quirk_store_path = config
        .socket_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.join("schema-quirks.json"));
    let state = Arc::new(EngineState::with_quirk_store_path(quirk_store_path));
    let cfg = Arc::new(config);

    let join_handle = tokio::spawn(async move {
        run_accept_loop(listener, cfg, state, shutdown_rx).await;
    });

    Ok(EngineHandle {
        endpoint,
        shutdown_tx,
        join_handle,
    })
}

fn compute_endpoint_label(config: &EngineConfig) -> io::Result<String> {
    #[cfg(windows)]
    {
        zain_transport::pipe_name_for_path(&config.socket_path)
    }
    #[cfg(not(windows))]
    {
        Ok(config.socket_path.to_string_lossy().into_owned())
    }
}

async fn run_accept_loop(
    #[allow(unused_mut)] mut listener: Listener,
    config: Arc<EngineConfig>,
    state: Arc<EngineState>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut next_conn_id: u64 = 1;
    loop {
        let accepted = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            res = listener.accept() => res,
        };
        let (stream, _) = match accepted {
            Ok(pair) => pair,
            Err(_) => break,
        };
        let conn_id = next_conn_id;
        next_conn_id += 1;
        let conn_cfg = Arc::clone(&config);
        let conn_state = Arc::clone(&state);
        let conn_shutdown = shutdown_rx.clone();
        tokio::spawn(async move {
            handle_connection(conn_id, stream, conn_cfg, conn_state, conn_shutdown).await;
        });
    }
}

async fn write_server_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &ServerFrame,
    max_bytes: usize,
) -> io::Result<()> {
    let mut line = serde_json::to_string(frame)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    if line.len() + 1 > max_bytes {
        let truncated = ServerFrame {
            v: frame.v,
            reply_to: frame.reply_to,
            event: ApiEvent::Error {
                code: ErrorCode::Internal,
                message: format!("outbound frame exceeded {max_bytes} bytes limit"),
            },
        };
        line = serde_json::to_string(&truncated)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    }
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

async fn read_client_frame<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
) -> Result<Option<ClientFrame>, (ErrorCode, String)> {
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let read_res = (&mut *reader)
            .take(max_bytes as u64 + 1)
            .read_until(b'\n', &mut bytes)
            .await;
        let n = match read_res {
            Ok(n) => n,
            Err(err) => {
                return Err((ErrorCode::InvalidRequest, format!("I/O read error: {err}")));
            }
        };
        if n > max_bytes {
            return Err((
                ErrorCode::InvalidRequest,
                format!("frame exceeds {max_bytes} bytes limit"),
            ));
        }
        if n == 0 {
            return Ok(None);
        }
        if !bytes.ends_with(b"\n") {
            return Err((
                ErrorCode::InvalidRequest,
                "frame interrupted before newline".to_string(),
            ));
        }
        let line = std::str::from_utf8(&bytes)
            .map_err(|err| (ErrorCode::InvalidRequest, format!("invalid UTF-8 frame: {err}")))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let frame: ClientFrame = serde_json::from_str(trimmed)
            .map_err(|err| (ErrorCode::InvalidRequest, format!("malformed JSON frame: {err}")))?;
        return Ok(Some(frame));
    }
}

async fn handle_connection(
    conn_id: u64,
    stream: Stream,
    config: Arc<EngineConfig>,
    state: Arc<EngineState>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    // Phase 1: Mandatory authenticated Hello within auth_timeout.
    let auth_frame = tokio::select! {
        biased;
        _ = shutdown_rx.changed() => return,
        res = tokio::time::timeout(config.auth_timeout, read_client_frame(&mut reader, config.max_frame_bytes)) => {
            match res {
                Ok(Ok(Some(frame))) => frame,
                Ok(Ok(None)) => return,
                Ok(Err((code, msg))) => {
                    let _ = write_server_frame(&mut write_half, &ServerFrame::event(ApiEvent::Error { code, message: msg }), config.max_frame_bytes).await;
                    return;
                }
                Err(_) => {
                    let _ = write_server_frame(&mut write_half, &ServerFrame::event(ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: "authentication timeout waiting for Hello".to_string(),
                    }), config.max_frame_bytes).await;
                    return;
                }
            }
        }
    };

    if auth_frame.v != API_VERSION_MAJOR {
        let _ = write_server_frame(
            &mut write_half,
            &ServerFrame::reply(
                auth_frame.id,
                ApiEvent::Error {
                    code: ErrorCode::UnsupportedVersion,
                    message: format!(
                        "unsupported protocol major version {}; expected {}",
                        auth_frame.v, API_VERSION_MAJOR
                    ),
                },
            ),
            config.max_frame_bytes,
        )
        .await;
        return;
    }

    match &auth_frame.request {
        ApiRequest::Hello {
            min_version,
            max_version,
            auth_token,
            ..
        } => {
            if *min_version > API_VERSION_MAJOR || *max_version < API_VERSION_MAJOR {
                let _ = write_server_frame(
                    &mut write_half,
                    &ServerFrame::reply(
                        auth_frame.id,
                        ApiEvent::Error {
                            code: ErrorCode::UnsupportedVersion,
                            message: "incompatible API version range".to_string(),
                        },
                    ),
                    config.max_frame_bytes,
                )
                .await;
                return;
            }
            let valid = auth_token
                .as_deref()
                .is_some_and(|tok| constant_time_eq(&config.auth_token, tok));
            if !valid {
                let _ = write_server_frame(
                    &mut write_half,
                    &ServerFrame::reply(
                        auth_frame.id,
                        ApiEvent::Error {
                            code: ErrorCode::InvalidRequest,
                            message: "authentication failed: missing or invalid auth_token"
                                .to_string(),
                        },
                    ),
                    config.max_frame_bytes,
                )
                .await;
                return;
            }
        }
        _ => {
            let _ = write_server_frame(
                &mut write_half,
                &ServerFrame::reply(
                    auth_frame.id,
                    ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: "authentication required: first frame must be Hello".to_string(),
                    },
                ),
                config.max_frame_bytes,
            )
            .await;
            return;
        }
    }

    let hello_ok = ServerFrame::reply(
        auth_frame.id,
        ApiEvent::HelloOk {
            version: API_VERSION_MAJOR,
            server: format!("zain-engine/{}", env!("CARGO_PKG_VERSION")),
            capabilities: vec![
                "auth_token".to_string(),
                "host_mediated_tools".to_string(),
                "command_risk_advisory".to_string(),
                "multi_session".to_string(),
                "runtime_commands".to_string(),
                "swarm_coordinator".to_string(),
                "advisory_failover".to_string(),
                "compaction".to_string(),
                "context_cap".to_string(),
                "fuzzy_rerank".to_string(),
                "soft_interrupt_ids".to_string(),
                "session_transfer".to_string(),
                "peek_session".to_string(),
            ],
        },
    );
    if write_server_frame(&mut write_half, &hello_ok, config.max_frame_bytes)
        .await
        .is_err()
    {
        return;
    }

    // Phase 2: Dedicated bounded writer loop + authenticated request processing.
    let (tx, mut rx) = mpsc::channel::<ServerFrame>(1024);
    let state_bg = Arc::clone(&state);
    let max_outbound = config.max_frame_bytes;
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if write_server_frame(&mut write_half, &frame, max_outbound)
                .await
                .is_err()
            {
                break;
            }
        }
        drop(state_bg);
    });

    loop {
        let next_frame = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            frame = read_client_frame(&mut reader, config.max_frame_bytes) => frame,
        };

        let frame = match next_frame {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err((code, msg)) => {
                let _ = tx.send(ServerFrame::event(ApiEvent::Error { code, message: msg })).await;
                break;
            }
        };

        if frame.v != API_VERSION_MAJOR {
            if tx
                .send(ServerFrame::reply(
                    frame.id,
                    ApiEvent::Error {
                        code: ErrorCode::UnsupportedVersion,
                        message: format!("unsupported protocol major version {}", frame.v),
                    },
                ))
                .await
                .is_err()
            {
                break;
            }
            continue;
        }

        let reply = dispatch_authenticated_request(conn_id, &tx, &state, frame.request).await;
        if tx.send(ServerFrame::reply(frame.id, reply)).await.is_err() {
            break;
        }
    }

    state.detach_connection_everywhere(conn_id).await;
    drop(tx);
    let _ = writer_task.await;
}

async fn dispatch_authenticated_request(
    conn_id: u64,
    tx: &mpsc::Sender<ServerFrame>,
    state: &Arc<EngineState>,
    request: ApiRequest,
) -> ApiEvent {
    match request {
        ApiRequest::Hello { .. } => ApiEvent::Error {
            code: ErrorCode::InvalidRequest,
            message: "duplicate Hello on already-authenticated connection".to_string(),
        },
        ApiRequest::Ping => ApiEvent::Pong,
        ApiRequest::CreateSession {
            working_dir,
            system_prompt,
        } => {
            let session = state
                .create_session(conn_id, tx.clone(), working_dir, system_prompt)
                .await;
            ApiEvent::Attached { session }
        }
        ApiRequest::ListSessions {
            include_archived,
            limit,
        } => {
            let sessions = state.list_sessions(include_archived, limit).await;
            ApiEvent::Sessions { sessions }
        }
        ApiRequest::AttachSession { session_id } => {
            match state.attach_session(&session_id, conn_id, tx.clone()).await {
                Some(session) => ApiEvent::Attached { session },
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::DetachSession { session_id } => {
            match state.detach_session(&session_id, conn_id).await {
                Some(_) => ApiEvent::Ok,
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::ArchiveSession { session_id } => {
            match state.archive_session(&session_id, true).await {
                Some(_) => ApiEvent::Ok,
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::RestoreSession { session_id } => {
            match state.archive_session(&session_id, false).await {
                Some(_) => ApiEvent::Ok,
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::ForkSession { session_id } => {
            match state.fork_session(&session_id, conn_id, tx.clone()).await {
                Some(session) => ApiEvent::SessionForked { session },
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::TransferSession { session_id } => {
            match state
                .transfer_session(&session_id, conn_id, tx.clone())
                .await
            {
                Some(session) => ApiEvent::SessionForked { session },
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::ConfigureTools { session_id, tools } => {
            match state.configure_tools(&session_id, tools).await {
                Some(_) => ApiEvent::Ok,
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::ListTools { session_id } => match state.list_tools(&session_id).await {
            Some(tools) => ApiEvent::Tools { session_id, tools },
            None => unknown_session_error(&session_id),
        },
        ApiRequest::GetHistory { session_id } => match state.get_history(&session_id).await {
            Some(messages) => ApiEvent::History {
                session_id,
                messages,
                images: Vec::new(),
            },
            None => unknown_session_error(&session_id),
        },
        ApiRequest::PeekSession { session_id, limit } => {
            match state.peek_session(&session_id, limit).await {
                Some(messages) => ApiEvent::History {
                    session_id,
                    messages,
                    images: Vec::new(),
                },
                None => unknown_session_error(&session_id),
            }
        }
        ApiRequest::Clear { session_id } => match state.clear_history(&session_id).await {
            Some(()) => ApiEvent::Ok,
            None => unknown_session_error(&session_id),
        },
        ApiRequest::SendMessage {
            session_id,
            content,
            no_reply,
            ..
        } => match state
            .start_message_turn(&session_id, content, no_reply)
            .await
        {
            Ok(()) => ApiEvent::Ok,
            Err((code, message)) => ApiEvent::Error { code, message },
        },
        ApiRequest::ToolResult {
            session_id,
            call_id,
            output,
            error,
        } => match state
            .submit_tool_result(&session_id, &call_id, output, error)
            .await
        {
            Ok(()) => ApiEvent::Ok,
            Err((code, message)) => ApiEvent::Error { code, message },
        },
        ApiRequest::Cancel { session_id } => match state.cancel_session(&session_id).await {
            Ok(()) => ApiEvent::Ok,
            Err((code, message)) => ApiEvent::Error { code, message },
        },
        ApiRequest::SoftInterrupt {
            session_id,
            content,
            images,
            urgent,
            client_id,
        } => match state
            .queue_soft_interrupt(&session_id, content, images, urgent, client_id)
            .await
        {
            Ok(()) => ApiEvent::Ok,
            Err((code, message)) => ApiEvent::Error { code, message },
        },
        ApiRequest::CancelSoftInterrupts {
            session_id,
            client_ids,
        } => match state.cancel_soft_interrupts(&session_id, client_ids).await {
            Ok(event) => event,
            Err((code, message)) => ApiEvent::Error { code, message },
        },
        ApiRequest::SetContextCap {
            session_id,
            max_context_tokens,
        } => match state.set_context_cap(&session_id, max_context_tokens).await {
            Some((resolved_cap, effective_budget)) => ApiEvent::ContextCapChanged {
                session_id,
                max_context_tokens: resolved_cap,
                effective_budget,
            },
            None => unknown_session_error(&session_id),
        },
        ApiRequest::Compact { session_id } => match state.compact_session(&session_id, None).await
        {
            Some(outcome) => ApiEvent::Compacted {
                session_id,
                message: if outcome.compacted {
                    format!(
                        "compacted {} -> {} tokens in {:.2}ms",
                        outcome.tokens_before, outcome.tokens_after, outcome.duration_ms
                    )
                } else {
                    "compaction skipped (history already within kept tail)".to_string()
                },
            },
            None => unknown_session_error(&session_id),
        },
        ApiRequest::RuntimeCommand {
            session_id,
            command,
            args,
        } => {
            state
                .execute_runtime_command(conn_id, tx.clone(), &session_id, command, args)
                .await
        }
        ApiRequest::GetRuntimeInfo { session_id } => match state.get_runtime_info(&session_id).await
        {
            Some(event) => event,
            None => unknown_session_error(&session_id),
        },
        ApiRequest::ListModels { session_id } => match state.list_models(&session_id).await {
            Some(event) => event,
            None => unknown_session_error(&session_id),
        },
        ApiRequest::Unknown => ApiEvent::Error {
            code: ErrorCode::UnknownRequest,
            message: "unknown request".to_string(),
        },
        _ => ApiEvent::Error {
            code: ErrorCode::UnknownRequest,
            message: "request not implemented in zain-engine".to_string(),
        },
    }
}
