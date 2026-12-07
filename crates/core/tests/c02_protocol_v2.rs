#![forbid(unsafe_code)]

//! C-02 integration suite against live `zain-core`:
//! - Dual-version capability negotiation (V1=8, V2=13)
//! - `T16`: DataRootLock exclusivity across processes + fencing_epoch bump & stale-epoch rejection
//! - `PROTO-01`: non-monotonic / replayed `cmd_id` fail-closed + guard mutation control
//! - Bidirectional `> 64 KiB` chunked request & `> 60 KiB` chunked response round-trip
//! - `ChunkReassembler` bounds (`> 16` streams, `> 4 MiB` stream, nested chunk rejection)

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use zain_contracts::{
    CHUNK_SOFT_LIMIT_BYTES, Capability, ChunkEnvelope, ChunkReassembler, ChunkReassemblyError,
    EffectProposeRequestPayload, FencingEpoch, IdReplayError, IdReplayGuard,
    LedgerExportRequestPayload, MAX_CONCURRENT_CHUNK_STREAMS, MAX_PAYLOAD_BYTES,
    MAX_REASSEMBLED_CHUNK_BYTES, PolicyRuleWire, PolicySetRequestPayload, Principal,
    ProtocolEnvelope, ProtocolErrorCode, ProtocolVersion, RequestEnvelope, RequestFields,
    ResponseEnvelope, decode_chunk_base64, encode_chunk_base64, encode_frame, read_frame,
};
use zain_core::load_fencing_epoch;

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c02-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("temp dir creation must succeed");
    path
}

fn spawn_core_with_data_root(data_root: &Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--data-root")
        .arg(data_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("zain-core must spawn cleanly")
}

fn send_envelope(child: &mut Child, envelope: &ProtocolEnvelope) {
    let frame = encode_frame(envelope).expect("frame must encode");
    let stdin = child.stdin.as_mut().expect("stdin piped");
    stdin.write_all(&frame).expect("write frame to zain-core");
    stdin.flush().expect("flush frame to zain-core");
}

fn recv_raw_envelope(child: &mut Child) -> ProtocolEnvelope {
    let stdout = child.stdout.as_mut().expect("stdout piped");
    read_frame(stdout).expect("zain-core must emit valid response frame")
}

fn recv_reassembled_envelope(child: &mut Child) -> (ProtocolEnvelope, usize) {
    let mut chunks = ChunkReassembler::new();
    let mut chunk_frames_seen = 0_usize;
    loop {
        let env = recv_raw_envelope(child);
        match env {
            ProtocolEnvelope::Chunk(chunk) => {
                chunk_frames_seen += 1;
                let bytes = decode_chunk_base64(&chunk.bytes).expect("valid chunk base64");
                if let Some(reassembled) = chunks
                    .push(chunk.stream_id, chunk.seq, chunk.last, &bytes)
                    .expect("chunk stream must reassemble cleanly")
                {
                    let inner: ProtocolEnvelope = serde_json::from_slice(&reassembled)
                        .expect("reassembled chunk must parse as ProtocolEnvelope");
                    return (inner, chunk_frames_seen);
                }
            }
            other => return (other, chunk_frames_seen),
        }
    }
}

fn close_and_kill(mut child: Child) {
    drop(child.stdin.take());
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn v2_req<P>(
    launch_id: u64,
    fencing_epoch: Option<FencingEpoch>,
    cmd_id: u64,
    payload: P,
) -> RequestFields<P> {
    RequestFields {
        protocol_version: ProtocolVersion::V2,
        principal: Principal::DesktopHost,
        launch_id,
        fencing_epoch,
        request_id: cmd_id,
        payload,
    }
}

#[test]
fn v2_capabilities_expand_to_13_while_v1_stays_frozen_at_8() {
    let root = unique_dir("caps");
    let mut child = spawn_core_with_data_root(&root);

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Capabilities(RequestFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 1,
            payload: Default::default(),
        })),
    );
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(fields)) => {
            assert_eq!(fields.protocol_version, ProtocolVersion::V1);
            assert_eq!(fields.payload.capabilities.len(), 8);
        }
        other => panic!("unexpected v1 capabilities: {other:?}"),
    }

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Capabilities(v2_req(
            1,
            None,
            2,
            Default::default(),
        ))),
    );
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(fields)) => {
            assert_eq!(fields.protocol_version, ProtocolVersion::V2);
            let caps = fields.payload.capabilities.as_slice();
            assert_eq!(caps.len(), 22);
            assert!(caps.contains(&Capability::EffectReconcile));
            assert!(caps.contains(&Capability::CoreOpenDispatches));
            assert!(caps.contains(&Capability::PolicyManage));
            assert!(caps.contains(&Capability::LedgerVerify));
            assert!(caps.contains(&Capability::LedgerExport));
            assert!(caps.contains(&Capability::CoverageRecordContext));
            assert!(caps.contains(&Capability::CoverageEvaluate));
            assert!(caps.contains(&Capability::ApprovalManage));
            assert!(caps.contains(&Capability::CoreModeManage));
            assert!(caps.contains(&Capability::LedgerAnchor));
            assert!(caps.contains(&Capability::InboxQuery));
            assert!(caps.contains(&Capability::GrantManage));
            assert!(caps.contains(&Capability::RolePinManage));
            assert!(caps.contains(&Capability::PlanModeManage));
        }
        other => panic!("unexpected v2 capabilities: {other:?}"),
    }

    close_and_kill(child);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn t16_data_root_lock_and_fencing_epoch_reject_stale_with_mutation_control() {
    let root = unique_dir("t16");
    let mut first = spawn_core_with_data_root(&root);

    send_envelope(
        &mut first,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(v2_req(
            1,
            None,
            1,
            Default::default(),
        ))),
    );
    let epoch1 = match recv_raw_envelope(&mut first) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(fields)) => {
            fields.payload.fencing_epoch.expect("version returns epoch")
        }
        other => panic!("unexpected version response: {other:?}"),
    };
    assert_eq!(epoch1.get(), 1);
    assert_eq!(load_fencing_epoch(&root).expect("epoch file"), epoch1);

    // Concurrent process on same data root must fail closed immediately (AlreadyLocked).
    let second = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--data-root")
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("second process should run");
    assert!(!second.status.success(), "duplicate Core must exit non-zero");

    close_and_kill(first);

    // Restarting bumps persistent epoch to 2.
    let mut restarted = spawn_core_with_data_root(&root);
    send_envelope(
        &mut restarted,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(v2_req(
            2,
            None,
            1,
            Default::default(),
        ))),
    );
    let epoch2 = match recv_raw_envelope(&mut restarted) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(fields)) => {
            fields.payload.fencing_epoch.expect("version returns bumped epoch")
        }
        other => panic!("unexpected version response after restart: {other:?}"),
    };
    assert!(epoch2.get() > epoch1.get(), "restart must bump fencing_epoch");

    // Stale fencing_epoch on V2 request yields non-fatal StaleFencingEpoch ProtocolError.
    let propose_payload = EffectProposeRequestPayload {
        logical_operation_id: "stale-epoch-op".to_string(),
        effect_class: "fs.read".to_string(),
        exact_target: "readme.md".to_string(),
        input_digest: "a".repeat(64),
        project_id: "proj-t16".to_string(),
        ..Default::default()
    };
    send_envelope(
        &mut restarted,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(v2_req(
            2,
            Some(epoch1),
            2,
            propose_payload.clone(),
        ))),
    );
    match recv_raw_envelope(&mut restarted) {
        ProtocolEnvelope::ProtocolError(err) => {
            assert_eq!(err.payload.code, ProtocolErrorCode::StaleFencingEpoch);
            assert_eq!(err.request_id, Some(2));
        }
        other => panic!("expected StaleFencingEpoch error, got {other:?}"),
    }

    // Missing fencing_epoch on V2 effect request yields MissingFencingEpoch.
    send_envelope(
        &mut restarted,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(v2_req(
            2,
            None,
            3,
            propose_payload.clone(),
        ))),
    );
    match recv_raw_envelope(&mut restarted) {
        ProtocolEnvelope::ProtocolError(err) => {
            assert_eq!(err.payload.code, ProtocolErrorCode::MissingFencingEpoch);
            assert_eq!(err.request_id, Some(3));
        }
        other => panic!("expected MissingFencingEpoch error, got {other:?}"),
    }

    // Core remains healthy and accepts the valid current epoch.
    send_envelope(
        &mut restarted,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(v2_req(
            2,
            Some(epoch2),
            4,
            propose_payload,
        ))),
    );
    match recv_raw_envelope(&mut restarted) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(resp)) => {
            assert_eq!(resp.payload.decision, "ALLOW");
        }
        other => panic!("expected EffectPropose response on current epoch, got {other:?}"),
    }

    // Production T16 epoch guard & bypass mutation control run in `zain_core::state::tests::t16_mutation_control_epoch_guard_can_reject_or_bypass`.
    assert!(!epoch2.accepts(epoch1));

    close_and_kill(restarted);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn proto01_cmd_id_replay_and_guard_mutation_control() {
    let root = unique_dir("proto01");
    let mut child = spawn_core_with_data_root(&root);

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Health(v2_req(1, None, 10, Default::default()))),
    );
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Health(_)) => {}
        other => panic!("unexpected health: {other:?}"),
    }

    // Sending non-monotonic cmd_id=10 again fails closed.
    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Health(v2_req(1, None, 10, Default::default()))),
    );
    drop(child.stdin.take());
    let status = child.wait().expect("wait failed child");
    assert!(!status.success(), "cmd_id replay must terminate Core fail-closed");

    // IdReplayGuard direct unit check (full PROTO-01 guard-bypass mutation control runs in `zain_core::state::tests`).
    let mut guard = IdReplayGuard::new();
    guard.observe(10).expect("10 accepted");
    assert_eq!(
        guard.observe(10).unwrap_err(),
        IdReplayError::Replay { id: 10, last: 10 }
    );
    assert_eq!(
        guard.observe(9).unwrap_err(),
        IdReplayError::NotStrictlyIncreasing { id: 9, last: 10 }
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn bidirectional_chunk_round_trip_and_bounds_enforcement() {
    let root = unique_dir("chunks");
    let mut child = spawn_core_with_data_root(&root);

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(v2_req(1, None, 1, Default::default()))),
    );
    let epoch = match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(fields)) => {
            fields.payload.fencing_epoch.expect("epoch")
        }
        other => panic!("unexpected version: {other:?}"),
    };

    // Build an oversized > 64 KiB V2 PolicySet request and transmit via ChunkEnvelope frames.
    let mut rules = Vec::new();
    for idx in 0..900 {
        rules.push(PolicyRuleWire {
            id: format!("rule-{idx:04}"),
            effect_class_prefix: format!("custom.tool.{idx:04}"),
            target_contains: Some(format!("subtarget-{idx:04}-padding-segment-0123456789")),
            scope: None,
            effect: "allow".to_string(),
        });
    }
    let big_req = ProtocolEnvelope::Request(RequestEnvelope::PolicySet(v2_req(
        1,
        Some(epoch),
        2,
        PolicySetRequestPayload {
            project_id: "proj-chunk".to_string(),
            mode: "auto".to_string(),
            rules,
            extra_critical_scopes: vec![],
        },
    )));
    let raw_big = serde_json::to_vec(&big_req).expect("serialize big request");
    assert!(
        raw_big.len() > MAX_PAYLOAD_BYTES,
        "test request must exceed single-frame limit (was {})",
        raw_big.len()
    );
    let slices: Vec<&[u8]> = raw_big.chunks(32 * 1024).collect();
    assert!(slices.len() >= 2);
    for (seq, slice) in slices.iter().enumerate() {
        let env = ProtocolEnvelope::Chunk(ChunkEnvelope {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: Some(epoch),
            stream_id: 100,
            seq: seq as u32,
            last: seq + 1 == slices.len(),
            bytes: encode_chunk_base64(slice),
        });
        send_envelope(&mut child, &env);
    }
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::PolicySet(resp)) => {
            assert_eq!(resp.payload.project_id, "proj-chunk");
            assert_eq!(resp.payload.mode, "auto");
        }
        other => panic!("expected chunked PolicySet response, got {other:?}"),
    }

    // Append enough proposals so LedgerExport exceeds CHUNK_SOFT_LIMIT_BYTES (60 KiB).
    let mut cmd_id = 10_u64;
    for idx in 0..170 {
        let req = ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(v2_req(
            1,
            Some(epoch),
            cmd_id,
            EffectProposeRequestPayload {
                logical_operation_id: format!("chunk-export-op-{idx:04}"),
                effect_class: "fs.read".to_string(),
                exact_target: format!("src/generated/module_{idx:04}_{}.rs", "x".repeat(160)),
                input_digest: format!("{idx:064x}"),
                project_id: "proj-chunk".to_string(),
                ..Default::default()
            },
        )));
        cmd_id += 1;
        send_envelope(&mut child, &req);
        match recv_raw_envelope(&mut child) {
            ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(_)) => {}
            other => panic!("unexpected propose response #{idx}: {other:?}"),
        }
    }

    // Request LedgerExport -> response must arrive as multiple Chunk frames reassembling cleanly.
    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::LedgerExport(v2_req(
            1,
            Some(epoch),
            cmd_id,
            LedgerExportRequestPayload {
                project_id: Some("proj-chunk".to_string()),
            },
        ))),
    );
    let (reassembled_resp, chunk_count) = recv_reassembled_envelope(&mut child);
    assert!(
        chunk_count >= 2,
        "large LedgerExport (> 60 KiB) must be chunked across >= 2 frames, saw {chunk_count}"
    );
    match reassembled_resp {
        ProtocolEnvelope::Response(ResponseEnvelope::LedgerExport(fields)) => {
            assert!(fields.payload.jsonl.len() > CHUNK_SOFT_LIMIT_BYTES);
            assert_eq!(fields.payload.first_seq, 1);
            assert!(fields.payload.last_seq >= 171);
        }
        other => panic!("expected reassembled LedgerExport, got {other:?}"),
    }

    // Nested chunk-in-chunk fails cleanly with ChunkError without crashing Core.
    let nested_inner = ProtocolEnvelope::Chunk(ChunkEnvelope {
        protocol_version: ProtocolVersion::V2,
        principal: Principal::DesktopHost,
        launch_id: 1,
        fencing_epoch: Some(epoch),
        stream_id: 501,
        seq: 0,
        last: true,
        bytes: encode_chunk_base64(b"{}"),
    });
    let nested_outer = ProtocolEnvelope::Chunk(ChunkEnvelope {
        protocol_version: ProtocolVersion::V2,
        principal: Principal::DesktopHost,
        launch_id: 1,
        fencing_epoch: Some(epoch),
        stream_id: 500,
        seq: 0,
        last: true,
        bytes: encode_chunk_base64(&serde_json::to_vec(&nested_inner).unwrap()),
    });
    send_envelope(&mut child, &nested_outer);
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::ProtocolError(err) => {
            assert_eq!(err.payload.code, ProtocolErrorCode::ChunkError);
        }
        other => panic!("nested chunk must yield ChunkError, got {other:?}"),
    }

    // Reassembler enforces MAX_CONCURRENT_CHUNK_STREAMS (16) and MAX_REASSEMBLED_CHUNK_BYTES (4 MiB).
    let mut local_reassembler = ChunkReassembler::new();
    for sid in 1..=(MAX_CONCURRENT_CHUNK_STREAMS as u64) {
        assert!(local_reassembler.push(sid, 0, false, b"a").unwrap().is_none());
    }
    let too_many = local_reassembler.push(999, 0, false, b"b").unwrap_err();
    assert_eq!(
        too_many,
        ChunkReassemblyError::TooManyStreams {
            active: MAX_CONCURRENT_CHUNK_STREAMS,
            max: MAX_CONCURRENT_CHUNK_STREAMS
        }
    );
    let mut size_reassembler = ChunkReassembler::new();
    let one_mib = vec![b'z'; 1024 * 1024];
    for seq in 0..4 {
        assert!(size_reassembler.push(1, seq, false, &one_mib).unwrap().is_none());
    }
    let oversized = size_reassembler.push(1, 4, true, b"x").unwrap_err();
    assert_eq!(
        oversized,
        ChunkReassemblyError::Oversized {
            stream_id: 1,
            bytes: MAX_REASSEMBLED_CHUNK_BYTES + 1,
            max: MAX_REASSEMBLED_CHUNK_BYTES
        }
    );

    close_and_kill(child);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn v1_rejects_v2_only_operations_fail_closed() {
    let root = unique_dir("v1-rejects-v2-op");
    let mut child = spawn_core_with_data_root(&root);

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::PolicySet(RequestFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 1,
            payload: PolicySetRequestPayload {
                project_id: "proj-v1-block".to_string(),
                mode: "skip".to_string(),
                rules: vec![],
                extra_critical_scopes: vec![],
            },
        })),
    );

    drop(child.stdin.take());
    let status = child.wait().expect("wait v1 fail-closed core");
    assert!(
        !status.success(),
        "V1 request for V2-only policy.set must fail closed"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn chunk_wrong_launch_id_and_nonzero_seq_slot_safety() {
    let root = unique_dir("chunk-launch-slot");
    let mut child = spawn_core_with_data_root(&root);

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(v2_req(
            1,
            None,
            1,
            Default::default(),
        ))),
    );
    let epoch = match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => f
            .payload
            .fencing_epoch
            .expect("v2 core must mint fencing epoch"),
        other => panic!("expected Version response, got {other:?}"),
    };

    for sid in 1..=(MAX_CONCURRENT_CHUNK_STREAMS as u64 + 4) {
        send_envelope(
            &mut child,
            &ProtocolEnvelope::Chunk(ChunkEnvelope {
                protocol_version: ProtocolVersion::V2,
                principal: Principal::DesktopHost,
                launch_id: 1,
                fencing_epoch: Some(epoch),
                stream_id: sid,
                seq: 1,
                last: false,
                bytes: encode_chunk_base64(b"hi"),
            }),
        );
        match recv_raw_envelope(&mut child) {
            ProtocolEnvelope::ProtocolError(err) => {
                assert_eq!(err.payload.code, ProtocolErrorCode::ChunkError);
            }
            other => panic!("expected ChunkError for seq=1, got {other:?}"),
        }
    }

    let valid_inner = ProtocolEnvelope::Request(RequestEnvelope::Health(v2_req(
        1,
        Some(epoch),
        2,
        Default::default(),
    )));
    send_envelope(
        &mut child,
        &ProtocolEnvelope::Chunk(ChunkEnvelope {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: Some(epoch),
            stream_id: 99,
            seq: 0,
            last: true,
            bytes: encode_chunk_base64(&serde_json::to_vec(&valid_inner).unwrap()),
        }),
    );
    match recv_raw_envelope(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Health(_)) => {}
        other => panic!("valid seq=0 chunk must still succeed after seq!=0 errors, got {other:?}"),
    }

    send_envelope(
        &mut child,
        &ProtocolEnvelope::Chunk(ChunkEnvelope {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 999,
            fencing_epoch: Some(epoch),
            stream_id: 100,
            seq: 0,
            last: true,
            bytes: encode_chunk_base64(b"{}"),
        }),
    );
    drop(child.stdin.take());
    let status = child.wait().expect("wait stale launch chunk exit");
    assert!(
        !status.success(),
        "Chunk with wrong launch_id must terminate fail-closed"
    );
    let _ = std::fs::remove_dir_all(&root);
}
