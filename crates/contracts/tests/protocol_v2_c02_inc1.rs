#![forbid(unsafe_code)]

//! C-02 Inc1 — contract tests for protocol v2 entry (SEC-09 / 07 §3).
//!
//! Baseline: v1 remains frozen and rejects foreign versions.
//! Target: V2 constant + fencing_epoch + chunk envelope shape.

use zain_contracts::*;

#[test]
fn v1_still_rejects_protocol_version_2_json() {
    let json = r#"{
        "protocol_version": 2,
        "kind": "request",
        "principal": "desktop_host",
        "launch_id": 7,
        "request_id": 11,
        "operation": "health",
        "payload": {}
    }"#;
    let err = serde_json::from_str::<ProtocolEnvelope>(json).expect_err("v2 must not decode as v1");
    assert!(
        err.to_string().contains("unsupported protocol version"),
        "unexpected error: {err}"
    );
}

#[test]
fn chunk_frame_round_trips() {
    let chunk = ChunkFrame {
        stream_id: 1,
        seq: 0,
        last: true,
        bytes: "AA==".to_string(),
    };
    let encoded = serde_json::to_string(&chunk).expect("encode");
    let decoded: ChunkFrame = serde_json::from_str(&encoded).expect("decode");
    assert_eq!(decoded, chunk);
    assert!(CHUNK_SOFT_LIMIT_BYTES < MAX_PAYLOAD_BYTES);
}

#[test]
fn id_replay_guard_rejects_replays_proto01() {
    let mut guard = IdReplayGuard::new();
    guard.observe(1).expect("first");
    guard.observe(2).expect("second");
    let err = guard.observe(2).expect_err("replay");
    assert!(matches!(err, IdReplayError::Replay { id: 2, last: 2 }));
    let err = guard.observe(1).expect_err("not increasing");
    assert!(matches!(
        err,
        IdReplayError::NotStrictlyIncreasing { id: 1, last: 2 }
    ));
}

#[test]
fn fencing_epoch_type_round_trips_and_rejects_stale() {
    let current = FencingEpoch::INITIAL.bump();
    assert_eq!(current.get(), 1);
    assert!(current.accepts(FencingEpoch::new(1)));
    assert!(current.accepts(FencingEpoch::new(2)));
    assert!(!current.accepts(FencingEpoch::new(0)));

    let encoded = serde_json::to_string(&current).expect("encode");
    assert_eq!(encoded, "1");
    let decoded: FencingEpoch = serde_json::from_str(&encoded).expect("decode");
    assert_eq!(decoded, current);
}

#[test]
fn protocol_v2_constant_equals_two() {
    assert_eq!(PROTOCOL_VERSION_V2, 2);
    assert_eq!(ProtocolVersion::V2.get(), 2);
}
