#![forbid(unsafe_code)]

//! C-26 (`17 §1` / `REC-01..REC-10`) integration tests against `LedgerStore` + `effect_engine`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use zain_contracts::{
    EffectDispatchRequestPayload, EffectProposeRequestPayload, EffectReconcileRequestPayload,
    EffectReportRequestPayload, FencingEpoch, PolicySetRequestPayload, ProtocolVersion,
    ReconcileObservationEvidenceWire,
};
use zain_core::{
    EffectError, LedgerStore, dispatch_effect, propose_effect, reconcile_effects, report_effect,
    set_project_policy,
};

static SEQ: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!("zain-c26-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&p).expect("create temp dir");
    p
}

fn setup_dispatched(
    store: &mut LedgerStore,
    root: &PathBuf,
    epoch: FencingEpoch,
    op_id: &str,
    effect_class: &str,
    target: &str,
    _approval_token: Option<&str>,
) -> String {
    let prop = propose_effect(
        store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-c26".to_string(),
            logical_operation_id: op_id.to_string(),
            effect_class: effect_class.to_string(),
            exact_target: target.to_string(),
            input_digest: "b".repeat(64),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(root.as_path()),
    )
    .expect("propose succeeds");
    assert_eq!(prop.decision, "ALLOW");
    let disp = dispatch_effect(
        store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: prop.grant_id,
            execution_identity: format!("exec-{op_id}"),
            project_id: "proj-c26".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(root.as_path()),
    )
    .expect("dispatch succeeds");
    disp.dispatch_id
}

#[test]
fn c26_reconcile_contracts_end_to_end_across_effect_classes() {
    let root = unique_dir("contracts");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::INITIAL.bump();

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-c26".to_string(),
            mode: "auto".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set auto policy");

    // 1. fs.write APPLIED via matching staged object id (REC-01 / REC-07)
    let d_fs_applied = setup_dispatched(&mut store, &root, epoch, "op-fs-1", "fs.write", "a.txt", None);
    let r1 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_fs_applied),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            evidence: Some(ReconcileObservationEvidenceWire {
                recorded_staged_object_id: Some("vol1:500".to_string()),
                current_target_object_id: Some("vol1:500".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile fs applied");
    assert_eq!(r1.reconciled[0].outcome, "APPLIED");
    assert_eq!(r1.reconciled[0].retry_safety, "ALREADY_APPLIED");

    // 2. fs.edit content-equivalent without staged object match stays UNKNOWN (REC-08)
    let d_fs_equiv = setup_dispatched(&mut store, &root, epoch, "op-fs-2", "fs.edit", "b.txt", None);
    let r2 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_fs_equiv),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            evidence: Some(ReconcileObservationEvidenceWire {
                recorded_staged_object_id: Some("vol1:999".to_string()),
                recorded_preimage_object_id: Some("vol1:100".to_string()),
                current_target_object_id: Some("vol1:100".to_string()),
                staged_object_present: Some(false),
                executor_quiescent: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile fs equiv");
    assert_eq!(r2.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(r2.reconciled[0].content_observation, "CONTENT_EQUIVALENT");
    assert_eq!(r2.reconciled[0].retry_safety, "BLOCKED_PENDING_INBOX");

    // 3. git.commit CAS NOT_APPLIED only with expected_old + intact reflog + quiescent (REC-02)
    let d_git_not = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-git-1",
        "git.commit",
        "refs/heads/main",
        None,
    );
    let r3 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_git_not),
            evidence: Some(ReconcileObservationEvidenceWire {
                expected_old_oid: Some("0001".to_string()),
                expected_new_oid: Some("0002".to_string()),
                current_ref_oid: Some("0001".to_string()),
                reflog_has_op_marker: Some(false),
                reflog_intact_since_dispatch: Some(true),
                executor_quiescent: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile git not applied");
    assert_eq!(r3.reconciled[0].outcome, "NOT_APPLIED");
    assert_eq!(r3.reconciled[0].retry_safety, "SAFE_TO_RETRY");

    // 4. git.push remote == old stays UNKNOWN (`REC-03`/`W6`)
    let d_push = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-push-1",
        "git.push",
        "origin/main",
        Some("approved-push"),
    );
    let r4 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_push),
            evidence: Some(ReconcileObservationEvidenceWire {
                observed_after_dispatch: Some(true),
                provider_fresh: Some(true),
                expected_old_oid: Some("old1".to_string()),
                expected_new_oid: Some("new2".to_string()),
                remote_ref_oid: Some("old1".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile git push");
    assert_eq!(r4.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(r4.reconciled[0].retry_safety, "DO_NOT_RETRY_UNSAFE");

    // 5. git.pr.merge stale read rejected (`REC-10`)
    let d_merge = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-merge-1",
        "git.pr.merge",
        "pr#42",
        None,
    );
    let r5 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_merge),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            evidence: Some(ReconcileObservationEvidenceWire {
                observed_after_dispatch: Some(false),
                provider_fresh: Some(true),
                pinned_head_sha: Some("sha-a".to_string()),
                current_pr_head_sha: Some("sha-a".to_string()),
                pr_merged: Some(true),
                merged_by_matches_credential: Some(true),
                merge_event_after_dispatch: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile stale pr merge");
    assert_eq!(r5.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(r5.reconciled[0].content_observation, "NOT_OBSERVED");

    // 6. terminal.input ALWAYS UNKNOWN + DO_NOT_RETRY_UNSAFE even with response_recorded
    let d_term = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-term-1",
        "terminal.input",
        "pty:1",
        Some("approved-term"),
    );
    let r6 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_term),
            evidence: Some(ReconcileObservationEvidenceWire {
                response_recorded: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile opaque terminal");
    assert_eq!(r6.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(r6.reconciled[0].retry_safety, "DO_NOT_RETRY_UNSAFE");

    // 7. P1 #1 regression guard: omitting `evidence` with `has_operation_receipt=true` cannot bypass contracts.
    for (op_id, class_name, target) in [
        ("op-bypass-fs", "fs.write", "bypass.txt"),
        ("op-bypass-push", "git.push", "origin/main"),
        ("op-bypass-term", "terminal.input", "pty:2"),
    ] {
        let did = setup_dispatched(&mut store, &root, epoch, op_id, class_name, target, None);
        let rec = reconcile_effects(
            &mut store,
            &EffectReconcileRequestPayload {
                mode: "observation".to_string(),
                dispatch_id: Some(did),
                has_operation_receipt: Some(true),
                executor_quiescent: Some(true),
                staged_unconsumed_and_preimage_intact: Some(true),
                evidence: None,
                ..Default::default()
            },
            "desktop_host",
        )
        .expect("reconcile without evidence succeeds conservatively");
        assert_eq!(
            rec.reconciled[0].outcome, "UNKNOWN",
            "omitting C-26 evidence must never promote `{class_name}` to APPLIED/NOT_APPLIED"
        );
    }

    // 8. P1 #1 regression guard: report_effect rejects APPLIED/NOT_APPLIED for opaque_never classes.
    let d_term_rep = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-term-rep",
        "terminal.input",
        "pty:3",
        Some("approved"),
    );
    let rep_err = report_effect(
        &mut store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: d_term_rep,
            outcome: "APPLIED".to_string(),
            project_id: "proj-c26".to_string(),
            content_observation: None,
            postcondition_digest: None,
            ..Default::default()
        },
        "desktop_host",
    )
    .expect_err("opaque terminal.input cannot report APPLIED");
    assert!(matches!(rep_err, EffectError::InvalidInput(_)));

    // 9. REC-05: git.pr.merge pr_merged=true with mismatched head SHA remains UNKNOWN.
    let d_merge_mismatch = setup_dispatched(
        &mut store,
        &root,
        epoch,
        "op-merge-mismatch",
        "git.pr.merge",
        "pr#43",
        None,
    );
    let r9 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(d_merge_mismatch),
            evidence: Some(ReconcileObservationEvidenceWire {
                observed_after_dispatch: Some(true),
                provider_fresh: Some(true),
                pinned_head_sha: Some("sha-a".to_string()),
                current_pr_head_sha: Some("sha-b".to_string()),
                pr_merged: Some(true),
                merged_by_matches_credential: Some(true),
                merge_event_after_dispatch: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile mismatched head pr merge");
    assert_eq!(r9.reconciled[0].outcome, "UNKNOWN");

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}
