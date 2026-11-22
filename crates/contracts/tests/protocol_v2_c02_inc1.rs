#![forbid(unsafe_code)]

//! C-02 Inc1 — contract tests for protocol v2 entry (SEC-09 / 07 §3).
//!
//! Baseline: v1 remains frozen and rejects foreign versions.
//! Target: V2 constant + fencing_epoch + chunk envelope shape.

use zain_contracts::*;

#[test]
fn protocol_version_2_deserializes_and_unknown_still_fails_closed() {
    let json = r#"{
        "protocol_version": 2,
        "kind": "request",
        "principal": "desktop_host",
        "launch_id": 7,
        "request_id": 11,
        "operation": "health",
        "payload": {}
    }"#;
    let decoded: ProtocolEnvelope = serde_json::from_str(json).expect("v2 must decode");
    match decoded {
        ProtocolEnvelope::Request(RequestEnvelope::Health(fields)) => {
            assert_eq!(fields.protocol_version, ProtocolVersion::V2);
        }
        other => panic!("unexpected envelope: {other:?}"),
    }

    let bad = r#"{
        "protocol_version": 99,
        "kind": "request",
        "principal": "desktop_host",
        "launch_id": 7,
        "request_id": 11,
        "operation": "health",
        "payload": {}
    }"#;
    let err = serde_json::from_str::<ProtocolEnvelope>(bad).expect_err("unknown version");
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

#[test]
fn cmd_id_alias_deserializes_as_request_id() {
    let json = r#"{
        "protocol_version": 2,
        "kind": "request",
        "principal": "desktop_host",
        "launch_id": 7,
        "cmd_id": 42,
        "operation": "health",
        "payload": {}
    }"#;
    let decoded: ProtocolEnvelope = serde_json::from_str(json).expect("cmd_id alias");
    match decoded {
        ProtocolEnvelope::Request(RequestEnvelope::Health(fields)) => {
            assert_eq!(fields.request_id, 42);
        }
        other => panic!("unexpected: {other:?}"),
    }

    let cancel = r#"{
        "protocol_version": 1,
        "kind": "cancel",
        "principal": "desktop_host",
        "launch_id": 7,
        "cmd_id": 9,
        "target_cmd_id": 8
    }"#;
    let decoded: ProtocolEnvelope = serde_json::from_str(cancel).expect("cancel aliases");
    match decoded {
        ProtocolEnvelope::Cancel(fields) => {
            assert_eq!(fields.request_id, 9);
            assert_eq!(fields.target_request_id, 8);
        }
        other => panic!("unexpected: {other:?}"),
    }
}

#[test]
fn decode_chunk_base64_round_trips_ascii() {
    let encoded = "aGVsbG8="; // "hello"
    let decoded = decode_chunk_base64(encoded).expect("base64");
    assert_eq!(decoded, b"hello");
    assert!(decode_chunk_base64("@@@@").is_err());
}

#[test]
fn chunk_reassembler_joins_in_order_and_rejects_gaps() {
    let mut reassembler = ChunkReassembler::new();
    assert_eq!(
        reassembler
            .push(7, 0, false, b"hello")
            .expect("first"),
        None
    );
    let finished = reassembler
        .push(7, 1, true, b" world")
        .expect("last")
        .expect("payload");
    assert_eq!(finished, b"hello world");
    assert_eq!(reassembler.active_stream_count(), 0);

    let err = reassembler
        .push(8, 1, true, b"gap")
        .expect_err("seq must start at 0");
    assert!(matches!(
        err,
        ChunkReassemblyError::UnexpectedSeq {
            stream_id: 8,
            expected: 0,
            got: 1
        }
    ));
}

#[test]
fn chunk_envelope_round_trips_on_protocol_envelope() {
    let envelope = ProtocolEnvelope::Chunk(ChunkEnvelope {
        protocol_version: ProtocolVersion::V1,
        principal: Principal::DesktopHost,
        launch_id: 9,
        fencing_epoch: Some(FencingEpoch::new(3)),
        stream_id: 1,
        seq: 0,
        last: true,
        bytes: "QQ==".to_string(),
    });
    let encoded = serde_json::to_string(&envelope).expect("encode");
    let decoded: ProtocolEnvelope = serde_json::from_str(&encoded).expect("decode");
    assert_eq!(decoded, envelope);
    assert!(encoded.contains("\"kind\":\"chunk\""));
}
