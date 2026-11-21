#![forbid(unsafe_code)]

//! C-01 Increment 1 — G3 thin spike tests (ACP `fs/write` via Core receipts).
//!
//! Proves propose → dispatch (fsynced) → report for S3 `acp.fs.write`, and that
//! an open dispatch (dispatch without report) can be marked
//! `EFFECT_OUTCOME_UNKNOWN`. Does **not** claim full C-01 / G3 DONE.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use zain_core::{
    DecisionKind, DispatchRequest, EFFECT_CLASS_ACP_FS_WRITE, EffectSpikeCore, OutcomeClass,
    ProposeRequest, RECEIPTS_FILE, ReportRequest, ReplayClass, SpikeError,
};

fn temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("zain-c01-inc1-{tag}-{nanos}"));
    fs::create_dir_all(&dir).expect("create spike temp root");
    dir
}

#[test]
fn acp_fs_write_happy_path_writes_propose_dispatch_report_receipts() {
    let root = temp_root("happy");
    let mut core = EffectSpikeCore::open(&root).expect("open spike core");

    let path = root.join("workspace").join("note.txt");
    let payload = b"hello from acp.fs.write spike";
    let input_digest = EffectSpikeCore::digest_bytes(payload);

    let proposed = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-acp-write-1".into(),
            exact_target: path.to_string_lossy().into_owned(),
            input_digest: input_digest.clone(),
            principal: "desktop_host".into(),
        })
        .expect("propose");
    assert_eq!(proposed.decision, DecisionKind::Allow);
    assert_eq!(proposed.replay_class, ReplayClass::Reconcilable);
    let grant_id = proposed.grant_id.expect("ALLOW requires grant_id");

    let dispatched = core
        .dispatch(DispatchRequest {
            grant_id: grant_id.clone(),
            execution_identity: "exec-1".into(),
        })
        .expect("dispatch");
    assert_eq!(dispatched.logical_operation_id, "op-acp-write-1");
    assert_eq!(dispatched.replay_class, ReplayClass::Reconcilable);

    // Simulate ACP client write after Core dispatch returned (release gate).
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(&path, payload).expect("write target");
    let postcondition = EffectSpikeCore::digest_bytes(&fs::read(&path).expect("read back"));
    assert_eq!(postcondition, input_digest);

    let reported = core
        .report(ReportRequest {
            dispatch_id: dispatched.dispatch_id.clone(),
            outcome: OutcomeClass::ConfirmedApplied,
            postcondition_digest: Some(postcondition),
        })
        .expect("report");
    assert_eq!(reported.outcome, OutcomeClass::ConfirmedApplied);
    assert!(core.open_dispatches().is_empty());

    let receipts = fs::read_to_string(root.join(RECEIPTS_FILE)).expect("read receipts");
    assert!(receipts.contains(EFFECT_CLASS_ACP_FS_WRITE));
    assert!(receipts.contains("\"kind\":\"effect.propose\""));
    assert!(receipts.contains("\"kind\":\"effect.dispatch\""));
    assert!(receipts.contains("\"kind\":\"effect.report\""));
    assert!(receipts.contains("CONFIRMED_APPLIED"));
    assert!(receipts.contains(&grant_id));
    assert!(receipts.contains(&dispatched.dispatch_id));
}

#[test]
fn open_dispatch_without_report_marks_effect_outcome_unknown() {
    let root = temp_root("unknown");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let proposed = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-kill-gap".into(),
            exact_target: "/tmp/spike-target.txt".into(),
            input_digest: EffectSpikeCore::digest_bytes(b"payload"),
            principal: "desktop_host".into(),
        })
        .expect("propose");
    let grant_id = proposed.grant_id.expect("grant");
    let dispatched = core
        .dispatch(DispatchRequest {
            grant_id,
            execution_identity: "exec-kill-gap".into(),
        })
        .expect("dispatch");

    let open = core.open_dispatches();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].dispatch_id, dispatched.dispatch_id);
    assert_eq!(open[0].replay_class, ReplayClass::Reconcilable);

    // Crash between dispatch and report → recovery marks UNKNOWN (no auto-continue).
    let unknown = core
        .mark_open_unknown(&dispatched.dispatch_id)
        .expect("mark unknown");
    assert_eq!(unknown.outcome, OutcomeClass::EffectOutcomeUnknown);
    assert!(core.open_dispatches().is_empty());

    let receipts = fs::read_to_string(core.receipts_path()).expect("receipts");
    assert!(receipts.contains("EFFECT_OUTCOME_UNKNOWN"));
}

#[test]
fn propose_is_idempotent_and_conflicts_on_input_digest_change() {
    let root = temp_root("idem");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let first = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-same".into(),
            exact_target: "a.txt".into(),
            input_digest: "digest-a".into(),
            principal: "desktop_host".into(),
        })
        .expect("first propose");
    let second = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-same".into(),
            exact_target: "a.txt".into(),
            input_digest: "digest-a".into(),
            principal: "desktop_host".into(),
        })
        .expect("idempotent propose");
    assert_eq!(first.grant_id, second.grant_id);
    assert_eq!(second.receipt_seq, 0);

    let conflict = core.propose_acp_fs_write(ProposeRequest {
        logical_operation_id: "op-same".into(),
        exact_target: "a.txt".into(),
        input_digest: "digest-b".into(),
        principal: "desktop_host".into(),
    });
    assert!(matches!(
        conflict,
        Err(SpikeError::OperationInputConflict { .. })
    ));
}

#[test]
fn reopen_replays_receipts_and_restores_open_dispatches() {
    let root = temp_root("reopen");
    let dispatch_id = {
        let mut core = EffectSpikeCore::open(&root).expect("open");
        let proposed = core
            .propose_acp_fs_write(ProposeRequest {
                logical_operation_id: "op-persist".into(),
                exact_target: "persist.txt".into(),
                input_digest: "digest-persist".into(),
                principal: "desktop_host".into(),
            })
            .expect("propose");
        let dispatched = core
            .dispatch(DispatchRequest {
                grant_id: proposed.grant_id.expect("grant"),
                execution_identity: "exec-persist".into(),
            })
            .expect("dispatch");
        dispatched.dispatch_id
    };

    let reopened = EffectSpikeCore::open(&root).expect("reopen");
    let open = reopened.open_dispatches();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].dispatch_id, dispatch_id);
    assert_eq!(open[0].logical_operation_id, "op-persist");
}

#[test]
fn dispatch_refuses_unknown_grant() {
    let root = temp_root("bad-grant");
    let mut core = EffectSpikeCore::open(&root).expect("open");
    let err = core.dispatch(DispatchRequest {
        grant_id: "grant-missing".into(),
        execution_identity: "exec".into(),
    });
    assert!(matches!(err, Err(SpikeError::UnknownGrant { .. })));
}
