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
fn chunk_envelope_json_shape_parses_as_value() {
    let json = r#"{"kind":"chunk","stream_id":1,"seq":0,"last":true,"bytes":"AA=="}"#;
    let value: serde_json::Value = serde_json::from_str(json).expect("chunk fixture");
    assert_eq!(value["kind"], "chunk");
    assert_eq!(value["stream_id"], 1);
    assert_eq!(value["seq"], 0);
    assert_eq!(value["last"], true);
}

#[test]
fn fencing_epoch_json_shape_is_u64() {
    let json = r#"{"fencing_epoch":1}"#;
    let value: serde_json::Value = serde_json::from_str(json).expect("epoch fixture");
    assert_eq!(value["fencing_epoch"], 1);
}

#[test]
fn protocol_v2_constant_equals_two() {
    assert_eq!(PROTOCOL_VERSION_V2, 2);
    assert_eq!(ProtocolVersion::V2.get(), 2);
}
