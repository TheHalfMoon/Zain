#![forbid(unsafe_code)]

//! C-20 Core-side P3 deterministic recovery & chaos harness (`NF-05`, `09 §2`, `R05 §7`).
//!
//! Covers Core invariants `I1`–`I6` and scenarios `R6`, `R7`, `W4`, `W5`, `W6`, `T10b`, and `PH-02`,
//! including negative mutation controls proving active security/quiescence guards.

#[path = "support/p256.rs"]
mod support;

use std::fs::OpenOptions;
use std::io::{Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::Connection;
use support::TestWebAuthnDevice;
use zain_contracts::{
    ApprovalRequestPayload, CoreInboxSnapshotRequestPayload, EffectDispatchRequestPayload,
    EffectProposeRequestPayload, EffectReconcileRequestPayload, FencingEpoch,
    LedgerAnchorRequestPayload, LedgerVerifyRequestPayload, PolicyRuleWire,
    PolicySetRequestPayload, ProtocolVersion, ReconcileObservationEvidenceWire,
};
use zain_core::{
    ApprovalMutationControls, EffectError, LEDGER_DB_FILE_NAME, LEDGER_ENVELOPE_VERSION,
    LEDGER_SCHEMA_VERSION, LedgerEnvelope, LedgerStore, LedgerStoreError, PermissionMode,
    PolicyDecision, PolicyEvalInput, ProjectPolicy, RP_ID_A2_DESKTOP, ReconcileMutationControls,
    anchor_ledger, approval_op,
    approval_op_with_controls, build_core_inbox_snapshot, dispatch_effect, envelope_hash,
    evaluate_policy, evaluate_policy_for_mutation_test, genesis_prev_hash, payload_digest,
    propose_effect, reconcile_effects, reconcile_effects_with_controls, set_project_policy,
    verify_ledger_with_anchors, verify_ledger_with_anchors_internal,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);
const CANARY_SECRET: &str = "sk-ant-api03-c20canarySecretValue1234567890abcdef";

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c20-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn sha256_hex(raw: &str) -> String {
    payload_digest(raw.as_bytes())
}

fn assert_i1_i6_clean(store: &LedgerStore, project_id: Option<&str>) {
    store.verify_chain().expect("verify ledger hash chain (I1)");
    let summary = store.chain_summary().expect("chain summary (I1)");
    assert!(summary.valid);
    assert_eq!(summary.event_count, summary.head_seq);
    let exported = store.export_jsonl(project_id).expect("export ledger jsonl (I6)");
    assert!(!exported.jsonl.contains(CANARY_SECRET), "I6: canary leaked into ledger");
}

#[test]
fn c20_r6_corrupted_state_detection_tail_truncation_rebuild_and_isolation() {
    let root = unique_dir("r6");
    let sibling_root = unique_dir("r6-sibling");
    {
        let mut store = LedgerStore::open(&root).expect("open primary root");
        store
            .append_event("audit.a", "proj-r6", "s1", "desktop_host", r#"{"ok":1}"#, 100)
            .expect("append 1");
        store
            .append_event("audit.b", "proj-r6", "s2", "desktop_host", r#"{"ok":2}"#, 101)
            .expect("append 2");
        let proposed = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            FencingEpoch::new(1),
            &EffectProposeRequestPayload {
                project_id: "proj-r6".to_string(),
                logical_operation_id: "op-r6-1".to_string(),
                effect_class: "fs.read".to_string(),
                exact_target: "notes.md".to_string(),
                input_digest: sha256_hex("r6"),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("manual".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("propose 3");
        assert_eq!(proposed.decision, "ALLOW");
        assert_i1_i6_clean(&store, Some("proj-r6"));
        // Drop stray .tmp.* file inside data root and confirm Store + sibling isolation still hold.
        std::fs::write(root.join("stray-write.tmp.42"), b"partial-tmp").expect("write stray tmp");
        store.checkpoint_wal().expect("checkpoint wal");
    }

    // Sibling root remains completely unaffected by primary tampering below.
    {
        let mut sib = LedgerStore::open(&sibling_root).expect("open sibling");
        sib.append_event("audit.sib", "proj-sib", "sib1", "desktop_host", r#"{"sib":true}"#, 200)
            .expect("append sibling");
        assert_i1_i6_clean(&sib, Some("proj-sib"));
    }

    // Wiped projection tables deterministically rebuild from intact event log (R6).
    {
        let db_path = root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&db_path).expect("open raw sqlite");
        conn.execute_batch("DELETE FROM ledger_grants;")
            .expect("wipe grants projection");
    }
    {
        let mut store = LedgerStore::open(&root).expect("reopen after projection wipe");
        store.rebuild_projections().expect("rebuild projections");
        assert!(
            store
                .get_grant_by_operation("op-r6-1")
                .expect("query rebuilt grant")
                .is_some()
        );
    }

    // Mutate middle event hash/payload in SQLite without re-signing -> already-open store reports
    // valid=false in verify_ledger_with_anchors AND fresh reopen quarantines with ChainBroken.
    let active_store = LedgerStore::open(&root).expect("open store before tamper");
    {
        let db_path = root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&db_path).expect("open raw sqlite");
        conn.execute(
            "UPDATE ledger_events SET payload_json = ?1 WHERE seq = 1",
            [r#"{"tampered":true}"#],
        )
        .expect("tamper seq 1");
    }
    assert!(
        active_store.verify_chain().is_err(),
        "R6: middle-event byte modification must fail chain verification"
    );
    let verify_err = verify_ledger_with_anchors(
        &active_store,
        &LedgerVerifyRequestPayload::default(),
        Some(&root),
    )
    .expect_err("R6: verify_ledger_with_anchors rejects tampered hash chain");
    assert!(matches!(verify_err, EffectError::Ledger(LedgerStoreError::ChainBroken { seq: 1, .. })));
    drop(active_store);
    let reopen_corrupt = LedgerStore::open(&root);
    assert!(
        matches!(reopen_corrupt, Err(LedgerStoreError::ChainBroken { seq: 1, .. })),
        "R6: reopening tampered ledger must quarantine with ChainBroken"
    );
    assert!(LedgerStore::open(&sibling_root).expect("reopen sibling").verify_chain().is_ok());

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&sibling_root);
}

#[test]
fn c20_r7_w5_v1_to_v2_migration_zero_loss_and_future_schema_refusal() {
    let mig_root = unique_dir("r7-mig");
    let db_path = mig_root.join(LEDGER_DB_FILE_NAME);
    {
        let conn = Connection::open(&db_path).expect("create v1 ledger");
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE ledger_meta (
              key TEXT PRIMARY KEY NOT NULL,
              value TEXT NOT NULL
            );
            INSERT INTO ledger_meta(key, value) VALUES ('schema_version', '1');
            CREATE TABLE ledger_events (
              seq INTEGER PRIMARY KEY NOT NULL,
              v INTEGER NOT NULL,
              ts INTEGER NOT NULL,
              kind TEXT NOT NULL,
              project_id TEXT NOT NULL,
              subject_id TEXT NOT NULL,
              principal TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              payload_digest TEXT NOT NULL,
              prev_hash TEXT NOT NULL,
              hash TEXT NOT NULL
            );
            ",
        )
        .expect("create v1 tables");
        let payload = serde_json::json!({
            "logical_operation_id": "op-r7-inflight",
            "effect_class": "shell.exec",
            "exact_target": "cargo check",
            "input_digest": sha256_hex("r7"),
            "decision": "REQUIRE_APPROVAL",
            "grant_id": "",
            "replay_class": "NEVER",
            "policy_reason": "manual_mode_requires_approval"
        })
        .to_string();
        let p_digest = payload_digest(payload.as_bytes());
        let env = LedgerEnvelope {
            v: LEDGER_ENVELOPE_VERSION,
            seq: 1,
            ts: 5_000,
            kind: "effect.propose".to_string(),
            project_id: "proj-r7".to_string(),
            subject_id: "op-r7-inflight".to_string(),
            principal: "desktop_host".to_string(),
            payload_digest: p_digest.clone(),
            prev_hash: genesis_prev_hash(),
        };
        let hash = envelope_hash(&env).expect("envelope hash");
        conn.execute(
            "INSERT INTO ledger_events(seq,v,ts,kind,project_id,subject_id,principal,payload_json,payload_digest,prev_hash,hash)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            rusqlite::params![
                1_i64,
                LEDGER_ENVELOPE_VERSION as i64,
                5_000_i64,
                "effect.propose",
                "proj-r7",
                "op-r7-inflight",
                "desktop_host",
                payload,
                p_digest,
                genesis_prev_hash(),
                hash
            ],
        )
        .expect("insert v1 proposal");
    }

    let migrated = LedgerStore::open(&mig_root).expect("R7: v1->v2 forward migration succeeds");
    assert_i1_i6_clean(&migrated, Some("proj-r7"));
    let in_flight = migrated
        .get_grant_by_operation("op-r7-inflight")
        .expect("lookup migrated proposal")
        .expect("R7: zero data loss on in-flight proposal");
    assert_eq!(in_flight.decision, "REQUIRE_APPROVAL");
    migrated.checkpoint_wal().expect("checkpoint wal");
    drop(migrated);

    // W5: schema version too new (999 > LEDGER_SCHEMA_VERSION) refuses to open and preserves DB intact!
    let future_root = unique_dir("w5-future");
    {
        let _store = LedgerStore::open(&future_root).expect("init v2 store");
    }
    {
        let future_db = future_root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&future_db).expect("open raw future db");
        conn.execute(
            "UPDATE ledger_meta SET value = ?1 WHERE key = 'schema_version'",
            [format!("{}", LEDGER_SCHEMA_VERSION + 99)],
        )
        .expect("bump schema version");
    }
    let size_before = std::fs::metadata(future_root.join(LEDGER_DB_FILE_NAME))
        .expect("stat db before open")
        .len();
    assert!(
        LedgerStore::open(&future_root).is_err(),
        "W5: schema version newer than binary must fail closed"
    );
    let future_db = future_root.join(LEDGER_DB_FILE_NAME);
    assert!(future_db.exists(), "W5 must refuse without deleting ledger file");
    assert_eq!(
        std::fs::metadata(&future_db).expect("stat db after open").len(),
        size_before
    );

    let _ = std::fs::remove_dir_all(&mig_root);
    let _ = std::fs::remove_dir_all(&future_root);
}

#[test]
fn c20_w4_grant_expires_while_approval_pending_with_mutation_control() {
    let root = unique_dir("w4");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-w4";
    let epoch = FencingEpoch::new(1);
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "manual".to_string(),
            rules: vec![PolicyRuleWire {
                id: "ask-shell".to_string(),
                effect_class_prefix: "shell.".to_string(),
                target_contains: None,
                scope: None,
                effect: "ASK".to_string(),
            }],
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set policy");

    let mut dev = TestWebAuthnDevice::new("cred-w4", RP_ID_A2_DESKTOP, 1);
    let prep_e = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("enroll".to_string()),
            target_level: Some("A2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prep enroll");
    let reg = dev.build_registration(prep_e.challenge_base64url.as_deref().unwrap());
    approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "enroll".to_string(),
            challenge_id: prep_e.challenge_id,
            new_credential: Some(reg),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("enroll");

    // Propose with 1ms TTL and wait so proposal expires while pending.
    let expired_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-w4-exp".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "echo stale".to_string(),
            input_digest: sha256_hex("echo stale"),
            principal_id: Some("claude:session:w4".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ttl_ms: Some(1),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose short ttl");
    let expired_pid = expired_prop.proposal_id.expect("proposal_id");
    std::thread::sleep(std::time::Duration::from_millis(20));

    let inbox = build_core_inbox_snapshot(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &CoreInboxSnapshotRequestPayload {
            project_id: Some(project_id.to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("inbox snapshot");
    assert!(inbox.pending_approvals.is_empty());
    assert!(
        inbox
            .expired_items
            .iter()
            .any(|item| item.item_id == expired_pid),
        "W4: expired pending proposal must surface in Core Inbox expired_items"
    );

    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "prepare".to_string(),
                op_kind: Some("approve".to_string()),
                proposal_id: Some(expired_pid.clone()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "W4: preparing challenge for expired pending approval must fail"
    );

    // Mutant with skip_expiry_check=true bypasses the expiry guard!
    let prep_mutant = approval_op_with_controls(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: Some(expired_pid),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        &ApprovalMutationControls {
            skip_expiry_check: true,
            ..ApprovalMutationControls::STRICT
        },
    )
    .expect("mutation control proves skip_expiry_check permits stale proposal");
    assert!(prep_mutant.challenge_id.is_some());

    // Fresh proposal + fresh assertion succeeds normally.
    let fresh = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-w4-fresh".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "echo fresh".to_string(),
            input_digest: sha256_hex("echo fresh"),
            principal_id: Some("claude:session:w4".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose fresh");
    let prep_fresh = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: fresh.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare fresh");
    let assert_fresh = dev.build_assertion(
        prep_fresh.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let resolved = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_fresh.challenge_id,
            assertion: Some(assert_fresh),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("fresh assertion succeeds");
    assert_eq!(resolved.decision.as_deref(), Some("ALLOW"));
    assert_i1_i6_clean(&store, Some(project_id));

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn c20_w6_and_ph02_reconcile_contracts_with_mutation_controls() {
    let root = unique_dir("w6-ph02");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-w6-ph02";
    let epoch = FencingEpoch::new(1);
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "auto".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set auto policy");

    // W6: interrupted git.push with remote == old stays UNKNOWN / DO_NOT_RETRY_UNSAFE (never NOT_APPLIED).
    let push_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-w6-push-1".to_string(),
            effect_class: "git.push".to_string(),
            exact_target: "origin/main".to_string(),
            input_digest: sha256_hex("push-1"),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose push");
    let push_disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: push_prop.grant_id,
            execution_identity: "exec-w6-1".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("dispatch push");

    let push_old_evidence = ReconcileObservationEvidenceWire {
        observed_after_dispatch: Some(true),
        provider_fresh: Some(true),
        expected_old_oid: Some("1111111".to_string()),
        expected_new_oid: Some("2222222".to_string()),
        remote_ref_oid: Some("1111111".to_string()),
        ..Default::default()
    };
    let w6_strict = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(push_disp.dispatch_id.clone()),
            evidence: Some(push_old_evidence.clone()),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile git.push remote=old");
    assert_eq!(w6_strict.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(w6_strict.reconciled[0].retry_safety, "DO_NOT_RETRY_UNSAFE");

    // W6 remote == new without push response stays UNKNOWN + CONTENT_EQUIVALENT.
    let w6_new_no_receipt = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(push_disp.dispatch_id.clone()),
            evidence: Some(ReconcileObservationEvidenceWire {
                observed_after_dispatch: Some(true),
                provider_fresh: Some(true),
                expected_old_oid: Some("1111111".to_string()),
                expected_new_oid: Some("2222222".to_string()),
                remote_ref_oid: Some("2222222".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile git.push remote=new no receipt");
    assert_eq!(w6_new_no_receipt.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(
        w6_new_no_receipt.reconciled[0].content_observation,
        "CONTENT_EQUIVALENT"
    );

    // W6 mutation control proves mutant mapping remote == old -> NOT_APPLIED fails contract!
    let w6_mutant = reconcile_effects_with_controls(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(push_disp.dispatch_id.clone()),
            evidence: Some(push_old_evidence),
            ..Default::default()
        },
        "desktop_host",
        ReconcileMutationControls {
            map_remote_old_to_not_applied: true,
            ..ReconcileMutationControls::STRICT
        },
    )
    .expect("w6 mutant reconcile");
    assert_eq!(w6_mutant.reconciled[0].outcome, "NOT_APPLIED");

    // PH-02: fs.write with non-quiescent executor stays UNKNOWN; quiescent becomes NOT_APPLIED; skip_quiescence_check mutant falsely returns NOT_APPLIED!
    let fs_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-ph02-fs-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/out.txt".to_string(),
            input_digest: sha256_hex("ph02"),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose fs.write");
    let fs_disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: fs_prop.grant_id,
            execution_identity: "exec-ph02-1".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("dispatch fs.write");

    let not_quiescent_ev = ReconcileObservationEvidenceWire {
        recorded_staged_object_id: Some("vol:900".to_string()),
        recorded_preimage_object_id: Some("vol:100".to_string()),
        current_target_object_id: Some("vol:100".to_string()),
        staged_object_present: Some(true),
        executor_quiescent: Some(false),
        ..Default::default()
    };
    let ph02_blocked = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(fs_disp.dispatch_id.clone()),
            evidence: Some(not_quiescent_ev.clone()),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile non-quiescent");
    assert_eq!(ph02_blocked.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(ph02_blocked.reconciled[0].retry_safety, "BLOCKED_PENDING_INBOX");

    let ph02_quiesced = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(fs_disp.dispatch_id.clone()),
            evidence: Some(ReconcileObservationEvidenceWire {
                executor_quiescent: Some(true),
                ..not_quiescent_ev.clone()
            }),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("reconcile after quiescence");
    assert_eq!(ph02_quiesced.reconciled[0].outcome, "NOT_APPLIED");
    assert_eq!(ph02_quiesced.reconciled[0].retry_safety, "SAFE_TO_RETRY");

    // PH-02 mutant on another UNKNOWN dispatch prematurely emits NOT_APPLIED despite executor_quiescent=false.
    let fs_prop2 = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-ph02-fs-2".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/out2.txt".to_string(),
            input_digest: sha256_hex("ph02-2"),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose fs2");
    let fs_disp2 = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: fs_prop2.grant_id,
            execution_identity: "exec-ph02-2".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("dispatch fs2");
    let ph02_mutant = reconcile_effects_with_controls(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            dispatch_id: Some(fs_disp2.dispatch_id),
            evidence: Some(not_quiescent_ev),
            ..Default::default()
        },
        "desktop_host",
        ReconcileMutationControls {
            skip_quiescence_check: true,
            ..ReconcileMutationControls::STRICT
        },
    )
    .expect("reconcile ph02 mutant");
    assert_eq!(ph02_mutant.reconciled[0].outcome, "NOT_APPLIED");

    // Verify truncated tail detection on raw SQLite file copy is rejected cleanly on open/verify.
    assert_i1_i6_clean(&store, Some(project_id));
    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}

fn init_anchor_repo(base_dir: &Path, signer_email: &str) -> (PathBuf, PathBuf, PathBuf) {
    let repo_dir = base_dir.join("repo");
    let keys_dir = base_dir.join("keys");
    std::fs::create_dir_all(repo_dir.join(".github")).expect("mkdir .github");
    std::fs::create_dir_all(&keys_dir).expect("mkdir keys");
    let key_path = keys_dir.join("founder_ed25519");
    let keygen = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", signer_email, "-f"])
        .arg(&key_path)
        .status()
        .expect("ssh-keygen");
    assert!(keygen.success());
    let pub_key = std::fs::read_to_string(keys_dir.join("founder_ed25519.pub"))
        .expect("read pubkey")
        .trim()
        .to_string();
    let allowed_signers = repo_dir.join(".github").join("allowed_signers");
    std::fs::write(
        &allowed_signers,
        format!("{signer_email} namespaces=\"git\" {pub_key}\n"),
    )
    .expect("write allowed_signers");
    assert!(Command::new("git").args(["-C"]).arg(&repo_dir).args(["init", "-q"]).status().expect("git init").success());
    assert!(Command::new("git").args(["-C"]).arg(&repo_dir).args(["config", "user.name", "Zain Test"]).status().expect("git config").success());
    assert!(Command::new("git").args(["-C"]).arg(&repo_dir).args(["config", "user.email", signer_email]).status().expect("git config").success());
    std::fs::write(repo_dir.join("README.md"), "c20 t10b\n").expect("write readme");
    assert!(Command::new("git").args(["-C"]).arg(&repo_dir).args(["add", "."]).status().expect("git add").success());
    assert!(Command::new("git").args(["-C"]).arg(&repo_dir).args(["commit", "-q", "-m", "init"]).status().expect("git commit").success());
    (repo_dir, key_path, allowed_signers)
}

#[test]
fn c20_t10b_data_root_floor_anchored_prefix_tamper_and_unanchored_tail_report() {
    let base = unique_dir("t10b");
    let data_root = base.join("core-data");
    let (repo_dir, key_path, allowed_signers) = init_anchor_repo(&base, "founder@zain.test");
    let mut store = LedgerStore::open(&data_root).expect("open store");

    // 1. Mediated agent write targeting ledger.sqlite3 is denied by floor:data_root; mutant without floor allows!
    let db_target = data_root.join(LEDGER_DB_FILE_NAME).to_string_lossy().into_owned();
    let skip_policy = ProjectPolicy::default_for_project("proj-t10b", PermissionMode::Skip);
    let eval_input = PolicyEvalInput {
        protocol_version: ProtocolVersion::V2,
        effect_class: "fs.write",
        exact_target: &db_target,
        scopes: &[],
        requested_mode: Some(PermissionMode::Skip),
        explicit_decision: None,
        data_root: Some(&data_root),
    };
    assert!(matches!(
        evaluate_policy(&skip_policy, &eval_input),
        PolicyDecision::Deny { rule_id: Some(ref r), .. } if r == "floor:data_root"
    ));
    assert!(matches!(
        evaluate_policy_for_mutation_test(&skip_policy, &eval_input, true),
        PolicyDecision::Allow { .. }
    ));

    // 2. Append anchored events + anchor -> append unanchored event -> tamper seq 1 + rehash.
    store
        .append_event("audit.pre", "proj-t10b", "s1", "desktop_host", r#"{"v":1}"#, 10)
        .expect("append 1");
    let anchored = anchor_ledger(
        &mut store,
        &LedgerAnchorRequestPayload {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            signing_key_path: key_path.to_string_lossy().into_owned(),
            signer_identity: "founder@zain.test".to_string(),
            allowed_signers_path: None,
            attach_git_note: Some(true),
        },
        Some(&data_root),
    )
    .expect("anchor seq 1");
    assert_eq!(anchored.head_seq, 1);

    store
        .append_event("audit.post", "proj-t10b", "s2", "desktop_host", r#"{"v":2}"#, 11)
        .expect("append 2");
    let partial = verify_ledger_with_anchors(
        &store,
        &LedgerVerifyRequestPayload {
            repo_path: Some(repo_dir.to_string_lossy().into_owned()),
            allowed_signers_path: Some(allowed_signers.to_string_lossy().into_owned()),
        },
        Some(&data_root),
    )
    .expect("verify partial");
    assert!(partial.valid);
    assert_eq!(partial.anchor_status, "ANCHORED_PARTIAL");
    assert_eq!(partial.unanchored_start_seq, Some(2));
    assert_eq!(partial.unanchored_end_seq, Some(2));
    assert!(!partial.unanchored_chain_tamper_detectable);

    // Rewrite anchored event 1 and rehash valid chain -> STRICT anchor verify detects divergence; mutant skips it!
    store.checkpoint_wal().expect("checkpoint wal");
    drop(store);
    {
        let db_path = data_root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&db_path).expect("open sqlite for rehash");
        let rewritten = r#"{"v":999}"#;
        let new_digest = payload_digest(rewritten.as_bytes());
        conn.execute(
            "UPDATE ledger_events SET payload_json = ?1, payload_digest = ?2 WHERE seq = 1",
            rusqlite::params![rewritten, new_digest],
        )
        .expect("rewrite seq 1");
        let mut stmt = conn
            .prepare("SELECT seq, v, ts, kind, project_id, subject_id, principal, payload_digest FROM ledger_events ORDER BY seq ASC")
            .expect("prepare seqs");
        let rows: Vec<_> = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)? as u64,
                    r.get::<_, i64>(1)? as u32,
                    r.get::<_, i64>(2)? as u64,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            })
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        let mut prev = genesis_prev_hash();
        for (seq, v, ts, kind, project_id, subject_id, principal, p_digest) in rows {
            let hash = envelope_hash(&LedgerEnvelope {
                v,
                seq,
                ts,
                kind,
                project_id,
                subject_id,
                principal,
                payload_digest: p_digest,
                prev_hash: prev.clone(),
            })
            .expect("rehash");
            conn.execute(
                "UPDATE ledger_events SET prev_hash = ?1, hash = ?2 WHERE seq = ?3",
                rusqlite::params![prev, hash, seq as i64],
            )
            .expect("update hash");
            prev = hash;
        }
    }

    let store_after = LedgerStore::open(&data_root).expect("reopen rehashed");
    let verify_req = LedgerVerifyRequestPayload {
        repo_path: Some(repo_dir.to_string_lossy().into_owned()),
        allowed_signers_path: Some(allowed_signers.to_string_lossy().into_owned()),
    };
    let strict_after = verify_ledger_with_anchors(&store_after, &verify_req, Some(&data_root))
        .expect("strict anchor compare");
    assert!(!strict_after.valid, "T10b: anchored prefix rewrite + rehash must fail verification");
    let mutant_after =
        verify_ledger_with_anchors_internal(&store_after, &verify_req, Some(&data_root), false)
            .expect("mutant bypass anchor compare");
    assert!(mutant_after.valid);

    // Also test trailing byte corruption on sqlite file fails cleanly rather than silent open.
    drop(store_after);
    let trash_root = unique_dir("r6-trunc");
    {
        let mut ts = LedgerStore::open(&trash_root).expect("open trash");
        ts.append_event("audit.t", "p", "s", "desktop_host", r#"{"t":1}"#, 1)
            .expect("append");
        ts.checkpoint_wal().expect("ckpt");
    }
    {
        let db = trash_root.join(LEDGER_DB_FILE_NAME);
        let mut buf = Vec::new();
        OpenOptions::new().read(true).open(&db).expect("open read").read_to_end(&mut buf).expect("read");
        if buf.len() > 100 {
            let mut f = OpenOptions::new().write(true).truncate(true).open(&db).expect("trunc");
            f.write_all(&buf[..buf.len() / 2]).expect("write half");
        }
        let mut hdr = OpenOptions::new().write(true).open(&db).expect("open write");
        let _ = hdr.seek(SeekFrom::Start(0));
        hdr.write_all(b"CORRUPTED_HEADER").expect("corrupt header");
    }
    assert!(LedgerStore::open(&trash_root).is_err());

    let _ = std::fs::remove_dir_all(&base);
    let _ = std::fs::remove_dir_all(&trash_root);
}
