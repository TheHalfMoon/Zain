#![forbid(unsafe_code)]

//! C-01 Increment 3 — G3 process-loss / kill -9 *shape* harness.
//!
//! Deterministic library simulation of crash between durable dispatch and
//! report: drop in-memory `EffectSpikeCore`, reopen from fsynced JSONL
//! receipts, then `reconcile_after_process_loss` → every open dispatch is
//! `EFFECT_OUTCOME_UNKNOWN`. Covers S3 (`acp.fs.write`) and S2
//! (`codex.approval.exec_command`) in one receipt log.
//!
//! Explicit non-claims: OS `kill -9` of packaged `zain-core`; live ACP/Codex
//! adapter wiring; product ledger / protocol v2; C-01 / G3 DONE.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use zain_core::{
    DispatchRequest, EFFECT_CLASS_ACP_FS_WRITE, EFFECT_CLASS_CODEX_APPROVAL_EXEC, EffectSpikeCore,
    OutcomeClass, ProposeRequest, RECEIPTS_FILE, ReplayClass,
};

fn temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("zain-c01-inc3-{tag}-{nanos}"));
    fs::create_dir_all(&dir).expect("create spike temp root");
    dir
}

/// Kill -9 shape: propose+dispatch both seams, drop Core (no report), reopen,
/// reconcile → UNKNOWN for every open dispatch; receipts durable.
#[test]
fn process_loss_between_dispatch_and_report_yields_effect_outcome_unknown() {
    let root = temp_root("kill-shape");

    let (acp_dispatch_id, codex_dispatch_id) = {
        let mut core = EffectSpikeCore::open(&root).expect("open pre-crash core");

        let acp = core
            .propose_acp_fs_write(ProposeRequest {
                logical_operation_id: "op-acp-process-loss".into(),
                exact_target: "crash-target.txt".into(),
                input_digest: EffectSpikeCore::digest_bytes(b"payload-before-kill"),
                principal: "desktop_host".into(),
            })
            .expect("acp propose");
        let acp_dispatched = core
            .dispatch(DispatchRequest {
                grant_id: acp.grant_id.expect("acp grant"),
                execution_identity: "exec-acp-pre-kill".into(),
            })
            .expect("acp dispatch");

        let command = "echo process-loss-spike";
        let codex = core
            .propose_codex_exec_approval(ProposeRequest {
                logical_operation_id: "op-codex-process-loss".into(),
                exact_target: command.into(),
                input_digest: EffectSpikeCore::digest_bytes(command.as_bytes()),
                principal: "codex_adapter".into(),
            })
            .expect("codex propose");
        let codex_dispatched = core
            .dispatch(DispatchRequest {
                grant_id: codex.grant_id.expect("codex grant"),
                execution_identity: "exec-codex-pre-kill".into(),
            })
            .expect("codex dispatch");

        let open = core.open_dispatches();
        assert_eq!(open.len(), 2, "both dispatches open before simulated kill");

        // Durable dispatch receipts must exist before "process death".
        let receipts_before = fs::read_to_string(root.join(RECEIPTS_FILE)).expect("receipts");
        assert!(receipts_before.contains("\"kind\":\"effect.dispatch\""));
        assert!(!receipts_before.contains("EFFECT_OUTCOME_UNKNOWN"));
        assert!(!receipts_before.contains("\"kind\":\"effect.report\""));

        // Drop `core` here — library stand-in for kill -9 / abrupt process loss
        // with no report written.
        (
            acp_dispatched.dispatch_id,
            codex_dispatched.dispatch_id,
        )
    };

    // Recovery process: reopen from disk only (no in-memory carry-over).
    let mut recovered = EffectSpikeCore::open(&root).expect("reopen after process loss");
    let open = recovered.open_dispatches();
    assert_eq!(open.len(), 2);
    assert!(open.iter().any(|e| e.dispatch_id == acp_dispatch_id
        && e.effect_class == EFFECT_CLASS_ACP_FS_WRITE
        && e.replay_class == ReplayClass::Reconcilable));
    assert!(open.iter().any(|e| e.dispatch_id == codex_dispatch_id
        && e.effect_class == EFFECT_CLASS_CODEX_APPROVAL_EXEC
        && e.replay_class == ReplayClass::Never));

    let reports = recovered
        .reconcile_after_process_loss()
        .expect("reconcile after process loss");
    assert_eq!(reports.len(), 2);
    assert!(reports
        .iter()
        .all(|r| r.outcome == OutcomeClass::EffectOutcomeUnknown));
    assert!(recovered.open_dispatches().is_empty());

    let receipts = fs::read_to_string(recovered.receipts_path()).expect("post-reconcile receipts");
    assert_eq!(
        receipts.matches("EFFECT_OUTCOME_UNKNOWN").count(),
        2,
        "one UNKNOWN report per open dispatch"
    );
    assert!(receipts.contains(&acp_dispatch_id));
    assert!(receipts.contains(&codex_dispatch_id));
    assert!(receipts.contains(EFFECT_CLASS_ACP_FS_WRITE));
    assert!(receipts.contains(EFFECT_CLASS_CODEX_APPROVAL_EXEC));
}

#[test]
fn reconcile_after_process_loss_is_idempotent_when_nothing_open() {
    let root = temp_root("empty-reconcile");
    let mut core = EffectSpikeCore::open(&root).expect("open");
    let reports = core
        .reconcile_after_process_loss()
        .expect("empty reconcile");
    assert!(reports.is_empty());
}

#[test]
fn reconcile_does_not_touch_already_reported_dispatches() {
    let root = temp_root("mixed");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let reported_op = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-already-reported".into(),
            exact_target: "done.txt".into(),
            input_digest: "d-done".into(),
            principal: "desktop_host".into(),
        })
        .expect("propose reported");
    let reported_dispatch = core
        .dispatch(DispatchRequest {
            grant_id: reported_op.grant_id.expect("grant"),
            execution_identity: "exec-done".into(),
        })
        .expect("dispatch reported");
    core.report(zain_core::ReportRequest {
        dispatch_id: reported_dispatch.dispatch_id.clone(),
        outcome: OutcomeClass::ConfirmedApplied,
        postcondition_digest: Some("d-done".into()),
    })
    .expect("report confirmed");

    let open_op = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-still-open".into(),
            exact_target: "sleep 999".into(),
            input_digest: "d-open".into(),
            principal: "codex_adapter".into(),
        })
        .expect("propose open");
    let open_dispatch = core
        .dispatch(DispatchRequest {
            grant_id: open_op.grant_id.expect("grant"),
            execution_identity: "exec-open".into(),
        })
        .expect("dispatch open");

    let reports = core
        .reconcile_after_process_loss()
        .expect("reconcile only open");
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].dispatch_id, open_dispatch.dispatch_id);
    assert_eq!(reports[0].outcome, OutcomeClass::EffectOutcomeUnknown);

    let receipts = fs::read_to_string(core.receipts_path()).expect("receipts");
    assert!(receipts.contains("CONFIRMED_APPLIED"));
    assert_eq!(receipts.matches("EFFECT_OUTCOME_UNKNOWN").count(), 1);
}
