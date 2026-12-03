#![forbid(unsafe_code)]

use std::io::Write;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use std::time::{SystemTime, UNIX_EPOCH};
use zain_contracts::{
    CancelEnvelope, CancellationOutcome, CapabilitiesRequestPayload, Capability,
    EffectDispatchRequestPayload, EffectProposeRequestPayload, EffectReportRequestPayload,
    HealthRequestPayload, HealthStatus, MAX_PAYLOAD_BYTES, ObserveHealthRequestPayload, Principal,
    ProtocolEnvelope, ProtocolErrorCode, ProtocolErrorEnvelope, ProtocolErrorPayload,
    ProtocolErrorText, ProtocolVersion, RequestEnvelope, RequestFields, ResponseEnvelope,
    VersionRequestPayload, encode_frame, read_frame,
};

const LAUNCH_ID: u64 = 71;
const PROCESS_EXIT_TIMEOUT: Duration = Duration::from_secs(5);
const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(5);

fn spawn_core() -> Child {
    Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("owned Core binary must spawn")
}

fn spawn_core_with_data_root(data_root: &std::path::Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .args(["--data-root", data_root.to_str().expect("utf8 path")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("owned Core binary must spawn with --data-root")
}

fn request_fields<P>(request_id: u64, payload: P) -> RequestFields<P> {
    RequestFields {
        protocol_version: ProtocolVersion::V1,
        principal: Principal::DesktopHost,
        launch_id: LAUNCH_ID,
        fencing_epoch: None,
        request_id,
        payload,
    }
}

fn health_request(request_id: u64) -> ProtocolEnvelope {
    ProtocolEnvelope::Request(RequestEnvelope::Health(request_fields(
        request_id,
        HealthRequestPayload {},
    )))
}

fn version_request(request_id: u64) -> ProtocolEnvelope {
    ProtocolEnvelope::Request(RequestEnvelope::Version(request_fields(
        request_id,
        VersionRequestPayload {},
    )))
}

fn capabilities_request(request_id: u64) -> ProtocolEnvelope {
    ProtocolEnvelope::Request(RequestEnvelope::Capabilities(request_fields(
        request_id,
        CapabilitiesRequestPayload {},
    )))
}

fn observe_request(request_id: u64) -> ProtocolEnvelope {
    ProtocolEnvelope::Request(RequestEnvelope::ObserveHealth(request_fields(
        request_id,
        ObserveHealthRequestPayload {},
    )))
}

fn send(child: &mut Child, envelope: &ProtocolEnvelope) {
    let wire = encode_frame(envelope).expect("test envelope must fit frame budget");
    let stdin = child.stdin.as_mut().expect("child stdin must be piped");
    stdin.write_all(&wire).expect("frame write must succeed");
    stdin.flush().expect("frame flush must succeed");
}

fn receive(child: &mut Child) -> ProtocolEnvelope {
    read_frame(child.stdout.as_mut().expect("child stdout must be piped"))
        .expect("Core must emit one canonical frame")
}

fn wait_for_exit(child: &mut Child) -> bool {
    let deadline = Instant::now() + PROCESS_EXIT_TIMEOUT;
    loop {
        if let Some(status) = child.try_wait().expect("child status must be readable") {
            return status.success();
        }
        if Instant::now() >= deadline {
            child.kill().expect("timed-out child must be killable");
            let _ = child.wait();
            panic!("Core did not terminate within the bounded test window");
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

fn close_input_and_wait(child: &mut Child) -> bool {
    drop(child.stdin.take());
    wait_for_exit(child)
}

#[test]
fn health_version_and_capabilities_round_trip_over_owned_process() {
    let mut child = spawn_core();

    send(&mut child, &health_request(1));
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Health(fields)) => {
            assert_eq!(fields.launch_id, LAUNCH_ID);
            assert_eq!(fields.request_id, 1);
            assert_eq!(fields.payload.status, HealthStatus::Healthy);
        }
        other => panic!("unexpected health response: {other:?}"),
    }

    send(&mut child, &version_request(2));
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(fields)) => {
            assert_eq!(fields.launch_id, LAUNCH_ID);
            assert_eq!(fields.request_id, 2);
            assert_eq!(fields.payload.core_version, "0.0.0");
            assert_eq!(fields.payload.build_id, "s1-008-core-process");
            assert_eq!(
                fields.payload.fencing_epoch,
                Some(zain_contracts::FencingEpoch::new(1))
            );
        }
        other => panic!("unexpected version response: {other:?}"),
    }

    send(&mut child, &capabilities_request(3));
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(fields)) => {
            assert_eq!(fields.launch_id, LAUNCH_ID);
            assert_eq!(fields.request_id, 3);
            assert_eq!(
                fields.payload.capabilities.as_slice(),
                &[
                    Capability::Health,
                    Capability::Version,
                    Capability::Capabilities,
                    Capability::HealthObservation,
                    Capability::Cancellation,
                    Capability::EffectPropose,
                    Capability::EffectDispatch,
                    Capability::EffectReport,
                ]
            );
        }
        other => panic!("unexpected capabilities response: {other:?}"),
    }

    assert!(!close_input_and_wait(&mut child));
}

#[test]
fn observe_health_can_be_cancelled_and_recancel_is_terminal_noop() {
    let mut child = spawn_core();

    send(&mut child, &observe_request(1));
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::ObserveHealth(fields)) => {
            assert_eq!(fields.launch_id, LAUNCH_ID);
            assert_eq!(fields.request_id, 1);
        }
        other => panic!("unexpected observe response: {other:?}"),
    }

    send(
        &mut child,
        &ProtocolEnvelope::Cancel(CancelEnvelope {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: LAUNCH_ID,
            fencing_epoch: None,
            request_id: 2,
            target_request_id: 1,
        }),
    );
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Cancel(fields)) => {
            assert_eq!(fields.payload.outcome, CancellationOutcome::Cancelled);
        }
        other => panic!("unexpected cancel response: {other:?}"),
    }

    send(
        &mut child,
        &ProtocolEnvelope::Cancel(CancelEnvelope {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: LAUNCH_ID,
            fencing_epoch: None,
            request_id: 3,
            target_request_id: 1,
        }),
    );
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Cancel(fields)) => {
            assert_eq!(fields.payload.outcome, CancellationOutcome::AlreadyTerminal);
        }
        other => panic!("unexpected terminal cancel response: {other:?}"),
    }

    assert!(!close_input_and_wait(&mut child));
}

#[test]
fn replayed_command_exits_fail_closed_without_second_success() {
    let mut child = spawn_core();

    send(&mut child, &health_request(1));
    assert!(matches!(
        receive(&mut child),
        ProtocolEnvelope::Response(ResponseEnvelope::Health(_))
    ));

    send(&mut child, &health_request(1));
    assert!(!wait_for_exit(&mut child));
}

#[test]
fn stale_launch_exits_fail_closed() {
    let mut child = spawn_core();

    send(&mut child, &health_request(1));
    assert!(matches!(
        receive(&mut child),
        ProtocolEnvelope::Response(ResponseEnvelope::Health(_))
    ));

    let stale = ProtocolEnvelope::Request(RequestEnvelope::Health(RequestFields {
        protocol_version: ProtocolVersion::V1,
        principal: Principal::DesktopHost,
        launch_id: LAUNCH_ID + 1,
        fencing_epoch: None,
        request_id: 2,
        payload: HealthRequestPayload {},
    }));
    send(&mut child, &stale);
    assert!(!wait_for_exit(&mut child));
}

#[test]
fn oversized_declared_payload_exits_before_body_is_required() {
    let mut child = spawn_core();
    let declared = (MAX_PAYLOAD_BYTES as u32 + 1).to_be_bytes();
    let stdin = child.stdin.as_mut().expect("child stdin must be piped");
    stdin
        .write_all(&declared)
        .expect("oversized prefix write must succeed");
    stdin.flush().expect("oversized prefix flush must succeed");
    assert!(!wait_for_exit(&mut child));
}

#[test]
fn malformed_json_exits_fail_closed() {
    let mut child = spawn_core();
    let stdin = child.stdin.as_mut().expect("child stdin must be piped");
    stdin
        .write_all(&1_u32.to_be_bytes())
        .expect("malformed prefix write must succeed");
    stdin
        .write_all(b"{")
        .expect("malformed payload write must succeed");
    stdin.flush().expect("malformed frame flush must succeed");
    assert!(!wait_for_exit(&mut child));
}

#[test]
fn desktop_inbound_protocol_error_kind_is_rejected() {
    let mut child = spawn_core();
    let inbound = ProtocolEnvelope::ProtocolError(ProtocolErrorEnvelope {
        protocol_version: ProtocolVersion::V1,
        principal: Principal::DesktopHost,
        launch_id: LAUNCH_ID,
        request_id: Some(1),
        payload: ProtocolErrorPayload {
            code: ProtocolErrorCode::MalformedMessage,
            message: ProtocolErrorText::try_from("desktop must not send protocol_error")
                .expect("fixture error text must fit budget"),
        },
    });
    send(&mut child, &inbound);
    assert!(!wait_for_exit(&mut child));
}

#[test]
fn effect_propose_dispatch_report_chain_under_data_root() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_nanos();
    let data_root = std::env::temp_dir().join(format!("zain-core-effect-chain-{nanos}"));
    std::fs::create_dir_all(&data_root).expect("temp data root");
    let mut child = spawn_core_with_data_root(&data_root);
    send(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(request_fields(
            1,
            EffectProposeRequestPayload {
                logical_operation_id: "op-1".to_string(),
                effect_class: "acp.fs.write".to_string(),
                exact_target: "file.txt".to_string(),
                input_digest: "a".repeat(64),
                project_id: "proj".to_string(),
                ..Default::default()
            },
        ))),
    );
    let grant_id = match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(fields)) => {
            assert_eq!(fields.payload.decision, "ALLOW");
            assert_eq!(fields.payload.ledger_seq, 1);
            fields.payload.grant_id
        }
        other => panic!("unexpected propose response: {other:?}"),
    };
    send(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectDispatch(request_fields(
            2,
            EffectDispatchRequestPayload {
                grant_id,
                execution_identity: "exec-1".to_string(),
                project_id: "proj".to_string(),
                ..Default::default()
            },
        ))),
    );
    let dispatch_id = match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectDispatch(fields)) => {
            assert_eq!(fields.payload.ledger_seq, 2);
            fields.payload.dispatch_id
        }
        other => panic!("unexpected dispatch response: {other:?}"),
    };
    send(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectReport(request_fields(
            3,
            EffectReportRequestPayload {
                dispatch_id,
                outcome: "CONFIRMED_APPLIED".to_string(),
                project_id: "proj".to_string(),
                postcondition_digest: Some("b".repeat(64)),
                content_observation: None,
                ..Default::default()
            },
        ))),
    );
    match receive(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectReport(fields)) => {
            assert_eq!(fields.payload.outcome, "CONFIRMED_APPLIED");
            assert_eq!(fields.payload.ledger_seq, 3);
        }
        other => panic!("unexpected report response: {other:?}"),
    }
    assert!(!close_input_and_wait(&mut child)); // stdin EOF → TruncatedPrefix fail-closed
    assert!(data_root.join("zain-ledger.sqlite3").exists());
    let _ = std::fs::remove_dir_all(data_root);
}
