#![forbid(unsafe_code)]

//! C-04 & C-05 integration suite:
//! - `EFF-01`: missing, non-ALLOW, expired, and double-dispatched grants fail closed + mutation control
//! - `OPID-01`: idempotency + input-digest/target conflict rejection + mutation control
//! - `T6`: secret-handle boundary (raw credentials rejected before ledger write) + mutation control
//! - `POL-01`: deny-overrides under `Skip`, data-root & browser floors, immutable critical scopes + mutation control
//! - `T13`: dispatch-time policy revalidation after grant issuance + mutation control
//! - `17 §1` R-1/R-2/R-3 reconciliation + live `zain-core` kill recovery (`process_loss` -> `UNKNOWN`)

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use zain_contracts::{
    EffectDispatchRequestPayload, EffectProposeRequestPayload, EffectReconcileRequestPayload,
    FencingEpoch, OpenDispatchesRequestPayload, PolicyRuleWire, PolicySetRequestPayload,
    Principal, ProtocolEnvelope, ProtocolVersion, RequestEnvelope, RequestFields,
    ResponseEnvelope, encode_frame, read_frame,
};
use zain_core::{
    EffectError, LedgerStore, MANDATORY_CRITICAL_SCOPES, PermissionMode, PolicyDecision,
    PolicyEvalInput, PolicyRule, ProjectPolicy, RuleEffect, dispatch_effect, evaluate_policy,
    list_open_dispatches, propose_effect, reconcile_effects, report_effect, set_project_policy,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c04-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("temp dir creation must succeed");
    path
}

fn spawn_core(root: &Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--data-root")
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn zain-core")
}

fn send_v2(child: &mut Child, req: RequestEnvelope) {
    let frame = encode_frame(&ProtocolEnvelope::Request(req)).expect("encode");
    let stdin = child.stdin.as_mut().expect("stdin");
    stdin.write_all(&frame).expect("write");
    stdin.flush().expect("flush");
}

fn recv_v2(child: &mut Child) -> ProtocolEnvelope {
    let stdout = child.stdout.as_mut().expect("stdout");
    read_frame(stdout).expect("read")
}

fn req_fields<P>(
    launch_id: u64,
    epoch: Option<FencingEpoch>,
    cmd_id: u64,
    payload: P,
) -> RequestFields<P> {
    RequestFields {
        protocol_version: ProtocolVersion::V2,
        principal: Principal::DesktopHost,
        launch_id,
        fencing_epoch: epoch,
        request_id: cmd_id,
        payload,
    }
}

#[test]
fn eff01_and_opid01_enforce_grant_validity_expiry_single_dispatch_and_input_conflict() {
    let root = unique_dir("eff01");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-eff".to_string(),
            mode: "auto".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");

    // Missing / unknown grant fails closed (EFF-01).
    let err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: "grant-nonexistent".to_string(),
            execution_identity: "exec-missing".to_string(),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(err, EffectError::InvalidGrant(_)));

    // Manual/RequireApproval grant cannot be dispatched.
    let require_approval = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-manual-req".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/app.ts".to_string(),
            input_digest: "1".repeat(64),
            project_id: "proj-eff".to_string(),
            permission_mode: Some("manual".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose manual");
    assert_eq!(require_approval.decision, "REQUIRE_APPROVAL");
    assert!(require_approval.grant_id.is_empty());

    // OPID-01: idempotent retry succeeds, mutated input_digest conflicts.
    let p_allow = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-idemp-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/a.ts".to_string(),
            input_digest: "a".repeat(64),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose 1");
    assert_eq!(p_allow.decision, "ALLOW");
    let retry_same = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-idemp-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/a.ts".to_string(),
            input_digest: "a".repeat(64),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("idempotent retry");
    assert_eq!(retry_same.grant_id, p_allow.grant_id);
    assert_eq!(retry_same.ledger_seq, p_allow.ledger_seq);

    let conflict_err = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-idemp-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/a.ts".to_string(),
            input_digest: "b".repeat(64),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(conflict_err, EffectError::OperationInputConflict { .. }));

    // Dispatch once succeeds; double-dispatch rejected (EFF-01).
    let d1 = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p_allow.grant_id.clone(),
            execution_identity: "exec-1".to_string(),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("first dispatch");
    assert!(!d1.dispatch_id.is_empty());

    let double_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p_allow.grant_id,
            execution_identity: "exec-2".to_string(),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(double_err, EffectError::InvalidDispatch(_)));

    // Expired grant fails dispatch (EFF-01).
    let p_exp = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-exp-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/exp.ts".to_string(),
            input_digest: "e".repeat(64),
            project_id: "proj-eff".to_string(),
            ttl_ms: Some(1),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose short ttl");
    std::thread::sleep(Duration::from_millis(20));
    let exp_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p_exp.grant_id,
            execution_identity: "exec-exp".to_string(),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(exp_err, EffectError::InvalidGrant(_)));

    // P2-2: REQUIRE_APPROVAL -> explicit ALLOW updates the grant projection and permits dispatch.
    let pending_op = EffectProposeRequestPayload {
        logical_operation_id: "op-approve-transition".to_string(),
        effect_class: "fs.write".to_string(),
        exact_target: "src/needs-approval.ts".to_string(),
        input_digest: "e".repeat(64),
        project_id: "proj-eff".to_string(),
        permission_mode: Some("manual".to_string()),
        ..Default::default()
    };
    let req_approval = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &pending_op,
        "desktop_host",
        Some(&root),
    )
    .expect("initial manual proposal yields REQUIRE_APPROVAL");
    assert_eq!(req_approval.decision, "REQUIRE_APPROVAL");
    assert!(req_approval.grant_id.is_empty());

    let approved = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            explicit_decision: Some("allow".to_string()),
            ..pending_op.clone()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("explicit ALLOW resolves REQUIRE_APPROVAL grant");
    assert_eq!(approved.decision, "ALLOW");
    assert!(!approved.grant_id.is_empty());
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: approved.grant_id.clone(),
            execution_identity: "exec-approved".to_string(),
            project_id: "proj-eff".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolved grant dispatches cleanly");

    // OPID-01: changing scopes or secret_handles for an existing logical_operation_id conflicts.
    let scoped = EffectProposeRequestPayload {
        logical_operation_id: "op-scope-conflict".to_string(),
        effect_class: "acp.fs.write".to_string(),
        exact_target: "src/scoped.ts".to_string(),
        input_digest: "c".repeat(64),
        project_id: "proj-eff".to_string(),
        scopes: Some(vec!["workspace_write".to_string()]),
        ..Default::default()
    };
    propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &scoped,
        "desktop_host",
        Some(&root),
    )
    .expect("scoped proposal");
    let scope_conflict = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            scopes: Some(vec!["unallowlisted_egress".to_string()]),
            ..scoped
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("mutating scopes on existing operation must conflict");
    assert!(matches!(scope_conflict, EffectError::OperationInputConflict { .. }));

    // Real OPID-01 / EFF-01 guard-bypass mutation controls run in `zain_core::effect_engine::tests`.
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn t6_secret_boundary_rejects_raw_credentials_before_ledger_write_with_mutation_control() {
    let root = unique_dir("t6");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);

    let before_count = store.chain_summary().expect("summary").event_count;
    assert_eq!(before_count, 0);

    for (label, target, mission_id, handles) in [
        ("anthropic", "export ANTHROPIC_KEY=sk-ant-api03-1234567890", None, None),
        ("github", "Authorization Bearer ghp_abcdef1234567890", None, None),
        ("aws", "AWS=AKIAIOSFODNN7EXAMPLE", None, None),
        ("google", "src/google.ts", Some("AIzaSyDaB1234567890abcdefg"), None),
        ("mission-secret", "src/clean.ts", Some("sk-proj-1234567890abcdef"), None),
        ("pem", "-----BEGIN PRIVATE KEY-----\nMIIE...\n", None, None),
        (
            "bad-handle",
            "src/config.ts",
            None,
            Some(vec!["raw-secret-without-prefix".to_string()]),
        ),
    ] {
        let err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: format!("op-secret-{label}"),
                effect_class: "fs.write".to_string(),
                exact_target: target.to_string(),
                input_digest: "f".repeat(64),
                project_id: "proj-t6".to_string(),
                mission_id: mission_id.map(str::to_string),
                secret_handles: handles,
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .unwrap_err();
        assert!(
            matches!(err, EffectError::SecretBoundaryViolation(_)),
            "{label} must trigger SecretBoundaryViolation, got {err:?}"
        );
    }

    // Nothing touched the ledger.
    let after_count = store.chain_summary().expect("summary").event_count;
    assert_eq!(after_count, 0, "rejected secret payloads must never enter ledger");

    // Legitimate filename containing lowercase `aiza` is not false-positively blocked (P2-3).
    let faiza_ok = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-faiza-ok".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/faiza.ts".to_string(),
            input_digest: "a".repeat(64),
            project_id: "proj-t6".to_string(),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("legitimate faiza.ts must be allowed");
    assert_eq!(faiza_ok.decision, "ALLOW");

    // Valid opaque keyring handle succeeds.
    let ok = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-secret-handle-ok".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/env.ts".to_string(),
            input_digest: "d".repeat(64),
            project_id: "proj-t6".to_string(),
            secret_handles: Some(vec!["keyring:vault/openai".to_string()]),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("keyring handle accepted");
    assert_eq!(ok.decision, "ALLOW");

    // Real T6 guard-bypass mutation control runs in `zain_core::effect_engine::tests::t6_mutation_control_secret_guard_and_aiza_precision`.
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn pol01_and_t13_enforce_deny_overrides_floors_critical_scopes_and_dispatch_revalidation() {
    let root = unique_dir("pol01");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);

    // Policy in Skip mode with Blocked rule + empty extra_critical_scopes (mandatory 5 must remain!).
    let pol_resp = set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-pol".to_string(),
            mode: "skip".to_string(),
            rules: vec![PolicyRuleWire {
                id: "block-rm".to_string(),
                effect_class_prefix: "terminal.".to_string(),
                target_contains: Some("rm -rf".to_string()),
                scope: None,
                effect: "blocked".to_string(),
            }],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");
    for mandatory in MANDATORY_CRITICAL_SCOPES {
        assert!(pol_resp.critical_scopes.contains(&mandatory.to_string()));
    }

    // Skip mode cannot override Blocked rule (POL-01).
    let blocked = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-pol-blocked".to_string(),
            effect_class: "terminal.exec".to_string(),
            exact_target: "rm -rf /tmp/x".to_string(),
            input_digest: "1".repeat(64),
            project_id: "proj-pol".to_string(),
            permission_mode: Some("skip".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("blocked proposal records DENY");
    assert_eq!(blocked.decision, "DENY");
    assert!(blocked.grant_id.is_empty());

    // Data-root floor denies writes targeting data_root or ledger db (including traversal/extended/relative escapes) even in Skip mode.
    let root_name = root
        .file_name()
        .and_then(|s| s.to_str())
        .expect("temp dir has utf-8 folder name");
    for (idx, escape_target) in [
        root.join("zain-ledger.sqlite3").to_string_lossy().to_string(),
        format!(
            "{}/../{root_name}/custom.sqlite",
            root.parent().unwrap_or(&root).join("workspace").display()
        ),
        format!("../{root_name}/custom.sqlite"),
        format!(r"\\?\{}\custom.sqlite", root.display()),
    ]
    .into_iter()
    .enumerate()
    {
        let dr_deny = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: format!("op-pol-dataroot-{idx}"),
                effect_class: "fs.write".to_string(),
                exact_target: escape_target,
                input_digest: "2".repeat(64),
                project_id: "proj-pol".to_string(),
                permission_mode: Some("skip".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("data_root deny");
        assert_eq!(dr_deny.decision, "DENY", "floor:data_root must deny idx={idx}");
    }

    // Browser hard-block floor denies browser.payment in Skip mode.
    let browser_deny = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-pol-browser".to_string(),
            effect_class: "browser.payment".to_string(),
            exact_target: "https://checkout.example/pay".to_string(),
            input_digest: "3".repeat(64),
            project_id: "proj-pol".to_string(),
            permission_mode: Some("skip".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("browser floor deny");
    assert_eq!(browser_deny.decision, "DENY");

    // Mandatory critical scope requires explicit ALLOW even in Skip mode.
    let crit_req = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-pol-critical".to_string(),
            effect_class: "git.ref.update".to_string(),
            exact_target: "refs/heads/main".to_string(),
            input_digest: "4".repeat(64),
            project_id: "proj-pol".to_string(),
            scopes: Some(vec!["protected_ref_mutation".to_string()]),
            permission_mode: Some("skip".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("critical scope approval");
    assert_eq!(crit_req.decision, "REQUIRE_APPROVAL");

    // T13: grant issued under Auto, then Blocked rule added BEFORE dispatch -> PolicyDenied!
    let t13_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-t13-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/secret_config.ts".to_string(),
            input_digest: "5".repeat(64),
            project_id: "proj-pol".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("t13 propose");
    assert_eq!(t13_prop.decision, "ALLOW");

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-pol".to_string(),
            mode: "auto".to_string(),
            rules: vec![PolicyRuleWire {
                id: "revoke-secret-config".to_string(),
                effect_class_prefix: "fs.".to_string(),
                target_contains: Some("secret_config".to_string()),
                scope: None,
                effect: "blocked".to_string(),
            }],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("update policy");

    let t13_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: t13_prop.grant_id,
            execution_identity: "exec-t13".to_string(),
            project_id: "proj-pol".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(t13_err, EffectError::PolicyDenied(_)));

    // Unconfigured project honoring requested_mode="auto" evaluates identically at propose and dispatch time.
    let uncfg_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-uncfg-auto".to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: "src/uncfg.ts".to_string(),
            input_digest: "6".repeat(64),
            project_id: "proj-unconfigured".to_string(),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("unconfigured auto propose");
    assert_eq!(uncfg_prop.decision, "ALLOW");
    let uncfg_disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: uncfg_prop.grant_id,
            execution_identity: "exec-uncfg".to_string(),
            project_id: "proj-unconfigured".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("unconfigured auto dispatch must honor grant permission_mode");
    assert!(!uncfg_disp.dispatch_id.is_empty());

    // T13 clamp: grant proposed with requested_mode="auto" is still refused at dispatch if policy is tightened to manual.
    let clamp_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-t13-clamp".to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: "src/clamped.ts".to_string(),
            input_digest: "7".repeat(64),
            project_id: "proj-clamp".to_string(),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("clamp propose");
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-clamp".to_string(),
            mode: "manual".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("tighten policy to manual");
    let clamp_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: clamp_prop.grant_id,
            execution_identity: "exec-clamp".to_string(),
            project_id: "proj-clamp".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(clamp_err, EffectError::PolicyDenied(_)));

    // Mutation control: verify evaluate_policy with Blocked rule vs stripped rules diverges (POL-01/T13).
    let policy_with_block = ProjectPolicy {
        project_id: "m".to_string(),
        mode: PermissionMode::Skip,
        rules: vec![PolicyRule {
            id: "blk".to_string(),
            effect_class_prefix: "fs.".to_string(),
            target_contains: None,
            scope: None,
            effect: RuleEffect::Blocked,
        }],
        critical_scopes: ProjectPolicy::merge_critical_scopes(&[]),
        has_explicit_store_entry: true,
    };
    let decision_with_rule = evaluate_policy(
        &policy_with_block,
        &PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.write",
            exact_target: "a.txt",
            scopes: &[],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: None,
            data_root: Some(&root),
        },
    );
    assert!(matches!(decision_with_rule, PolicyDecision::Deny { .. }));
    let mut policy_mutant = policy_with_block.clone();
    policy_mutant.rules.clear();
    let mutant_decision = evaluate_policy(
        &policy_mutant,
        &PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.write",
            exact_target: "a.txt",
            scopes: &[],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: None,
            data_root: Some(&root),
        },
    );
    assert!(matches!(mutant_decision, PolicyDecision::Allow { .. }));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn reconciliation_rules_r1_r2_r3_and_live_kill_process_loss_recovery() {
    // Part A: 17 §1 R-1/R-2/R-3 observation reconciliation directly on LedgerStore.
    let root = unique_dir("reconcile-obs");
    let mut store = LedgerStore::open(&root).expect("open");
    let epoch = FencingEpoch::new(1);
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-rec".to_string(),
            mode: "auto".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .unwrap();

    let p = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-rec-write".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "out.txt".to_string(),
            input_digest: "9".repeat(64),
            project_id: "proj-rec".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();
    let d = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p.grant_id,
            execution_identity: "exec-rec".to_string(),
            project_id: "proj-rec".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();

    // 17 §1 R-2: CONTENT_EQUIVALENT WITHOUT operation receipt MUST stay UNKNOWN (never APPLIED!).
    let r2 = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            project_id: Some("proj-rec".to_string()),
            dispatch_id: Some(d.dispatch_id.clone()),
            has_operation_receipt: Some(false),
            executor_quiescent: Some(false),
            staged_unconsumed_and_preimage_intact: Some(false),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            postcondition_digest: Some("8".repeat(64)),
            ..Default::default()
        },
        "desktop_host",
    )
    .unwrap();
    assert_eq!(r2.reconciled.len(), 1);
    assert_eq!(r2.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(r2.reconciled[0].content_observation, "CONTENT_EQUIVALENT");
    assert_eq!(r2.reconciled[0].retry_safety, "BLOCKED_PENDING_INBOX");

    // NEVER replay class (with explicit human approval) reconciled without receipt yields UNKNOWN + DO_NOT_RETRY_UNSAFE.
    let p_never = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-never".to_string(),
            effect_class: "git.push".to_string(),
            exact_target: "origin/feat".to_string(),
            input_digest: "7".repeat(64),
            project_id: "proj-rec".to_string(),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();
    assert_eq!(p_never.decision, "ALLOW");
    assert_eq!(p_never.replay_class, "NEVER");
    let d_never = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p_never.grant_id,
            execution_identity: "exec-push".to_string(),
            project_id: "proj-rec".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();
    let rec_never = reconcile_effects(
        &mut store,
        &EffectReconcileRequestPayload {
            mode: "observation".to_string(),
            project_id: Some("proj-rec".to_string()),
            dispatch_id: Some(d_never.dispatch_id.clone()),
            has_operation_receipt: Some(false),
            executor_quiescent: Some(true),
            staged_unconsumed_and_preimage_intact: Some(false),
            content_observation: None,
            postcondition_digest: None,
            ..Default::default()
        },
        "desktop_host",
    )
    .unwrap();
    assert_eq!(rec_never.reconciled[0].outcome, "UNKNOWN");
    assert_eq!(rec_never.reconciled[0].retry_safety, "DO_NOT_RETRY_UNSAFE");
    // R-1 SAFE replay class can report APPLIED cleanly and leave zero open dispatches.
    let p_safe = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-safe-read".to_string(),
            effect_class: "fs.read".to_string(),
            exact_target: "notes.md".to_string(),
            input_digest: "4".repeat(64),
            project_id: "proj-rec".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();
    assert_eq!(p_safe.replay_class, "SAFE");
    let d_safe = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: p_safe.grant_id,
            execution_identity: "exec-read".to_string(),
            project_id: "proj-rec".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap();
    let rep_safe = report_effect(
        &mut store,
        ProtocolVersion::V2,
        &zain_contracts::EffectReportRequestPayload {
            dispatch_id: d_safe.dispatch_id,
            outcome: "APPLIED".to_string(),
            project_id: "proj-rec".to_string(),
            postcondition_digest: None,
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            ..Default::default()
        },
        "desktop_host",
    )
    .unwrap();
    assert_eq!(rep_safe.outcome, "APPLIED");
    assert!(list_open_dispatches(&store, &OpenDispatchesRequestPayload { project_id: None }).unwrap().dispatches.is_empty());
    drop(store);
    let _ = std::fs::remove_dir_all(&root);

    // Part B: Live OS kill of zain-core mid-dispatch -> reopen -> core.open_dispatches -> process_loss reconcile!
    let live_root = unique_dir("reconcile-live-kill");
    let mut core1 = spawn_core(&live_root);

    send_v2(
        &mut core1,
        RequestEnvelope::Version(req_fields(1, None, 1, Default::default())),
    );
    let epoch1 = match recv_v2(&mut core1) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => f.payload.fencing_epoch.unwrap(),
        other => panic!("unexpected version: {other:?}"),
    };
    send_v2(
        &mut core1,
        RequestEnvelope::PolicySet(req_fields(
            1,
            Some(epoch1),
            2,
            PolicySetRequestPayload {
                project_id: "proj-live".to_string(),
                mode: "auto".to_string(),
                rules: vec![],
                extra_critical_scopes: vec![],
            },
        )),
    );
    let _ = recv_v2(&mut core1);

    send_v2(
        &mut core1,
        RequestEnvelope::EffectPropose(req_fields(
            1,
            Some(epoch1),
            3,
            EffectProposeRequestPayload {
                logical_operation_id: "op-crash-mid-dispatch".to_string(),
                effect_class: "acp.fs.write".to_string(),
                exact_target: "src/crashed.ts".to_string(),
                input_digest: "6".repeat(64),
                project_id: "proj-live".to_string(),
                ..Default::default()
            },
        )),
    );
    let grant_id = match recv_v2(&mut core1) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(f)) => f.payload.grant_id,
        other => panic!("unexpected propose: {other:?}"),
    };

    send_v2(
        &mut core1,
        RequestEnvelope::EffectDispatch(req_fields(
            1,
            Some(epoch1),
            4,
            EffectDispatchRequestPayload {
                grant_id,
                execution_identity: "exec-crash".to_string(),
                project_id: "proj-live".to_string(),
                ..Default::default()
            },
        )),
    );
    let dispatch_id = match recv_v2(&mut core1) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectDispatch(f)) => f.payload.dispatch_id,
        other => panic!("unexpected dispatch: {other:?}"),
    };

    // Abrupt OS kill mid-dispatch before any effect.report arrives.
    core1.kill().expect("kill core1");
    let _ = core1.wait();

    // Restart Core against the same data_root.
    let mut core2 = spawn_core(&live_root);
    send_v2(
        &mut core2,
        RequestEnvelope::Version(req_fields(2, None, 1, Default::default())),
    );
    let epoch2 = match recv_v2(&mut core2) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => f.payload.fencing_epoch.unwrap(),
        other => panic!("unexpected version2: {other:?}"),
    };
    assert!(epoch2.get() > epoch1.get());

    send_v2(
        &mut core2,
        RequestEnvelope::CoreOpenDispatches(req_fields(
            2,
            Some(epoch2),
            2,
            OpenDispatchesRequestPayload { project_id: None },
        )),
    );
    match recv_v2(&mut core2) {
        ProtocolEnvelope::Response(ResponseEnvelope::CoreOpenDispatches(f)) => {
            assert_eq!(f.payload.dispatches.len(), 1);
            assert_eq!(f.payload.dispatches[0].dispatch_id, dispatch_id);
        }
        other => panic!("expected open dispatches, got {other:?}"),
    }

    send_v2(
        &mut core2,
        RequestEnvelope::EffectReconcile(req_fields(
            2,
            Some(epoch2),
            3,
            EffectReconcileRequestPayload {
                mode: "process_loss".to_string(),
                project_id: None,
                ..Default::default()
            },
        )),
    );
    match recv_v2(&mut core2) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectReconcile(f)) => {
            assert_eq!(f.payload.reconciled.len(), 1);
            assert_eq!(f.payload.reconciled[0].dispatch_id, dispatch_id);
            assert_eq!(f.payload.reconciled[0].outcome, "UNKNOWN");
            assert_eq!(f.payload.reconciled[0].retry_safety, "BLOCKED_PENDING_INBOX");
        }
        other => panic!("expected reconcile response, got {other:?}"),
    }

    // P2-2: subsequent observation reconciliation upgrades UNKNOWN -> APPLIED.
    send_v2(
        &mut core2,
        RequestEnvelope::EffectReconcile(req_fields(
            2,
            Some(epoch2),
            4,
            EffectReconcileRequestPayload {
                mode: "observation".to_string(),
                dispatch_id: Some(dispatch_id.clone()),
                content_observation: Some("CONTENT_EQUIVALENT".to_string()),
                evidence: Some(zain_contracts::ReconcileObservationEvidenceWire {
                    recorded_staged_object_id: Some("vol1:staged-p2".to_string()),
                    current_target_object_id: Some("vol1:staged-p2".to_string()),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )),
    );
    match recv_v2(&mut core2) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectReconcile(f)) => {
            assert_eq!(f.payload.reconciled.len(), 1);
            assert_eq!(f.payload.reconciled[0].dispatch_id, dispatch_id);
            assert_eq!(f.payload.reconciled[0].outcome, "APPLIED");
        }
        other => panic!("expected observation upgrade response, got {other:?}"),
    }

    send_v2(
        &mut core2,
        RequestEnvelope::LedgerVerify(req_fields(2, Some(epoch2), 5, Default::default())),
    );
    match recv_v2(&mut core2) {
        ProtocolEnvelope::Response(ResponseEnvelope::LedgerVerify(f)) => {
            assert!(f.payload.valid);
            assert_eq!(f.payload.event_count, 5);
        }
        other => panic!("expected LedgerVerify, got {other:?}"),
    }

    drop(core2.stdin.take());
    let _ = core2.kill();
    let _ = core2.wait();
    let _ = std::fs::remove_dir_all(&live_root);
}

#[test]
fn c17_mediation_tagging_and_scoped_provider_grant_revalidation() {
    let root = unique_dir("c17-mediation");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: "proj-c17".to_string(),
            mode: "manual".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set manual policy");

    // 1. Invalid mediation string fails closed.
    let bad_med = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-bad-mediation".to_string(),
            effect_class: "obs.provider.post_tool_use".to_string(),
            exact_target: "src/file.ts".to_string(),
            input_digest: "1".repeat(64),
            project_id: "proj-c17".to_string(),
            mediation: Some("SPOOFED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(bad_med, EffectError::InvalidInput(_)));

    // 2. UNMEDIATED cannot supply explicit_decision=ALLOW or mint grants.
    let spoof_allow = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-unmed-allow".to_string(),
            effect_class: "obs.provider.post_tool_use".to_string(),
            exact_target: "src/file.ts".to_string(),
            input_digest: "2".repeat(64),
            project_id: "proj-c17".to_string(),
            mediation: Some("UNMEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(spoof_allow, EffectError::InvalidInput(_)));

    // 3. Valid UNMEDIATED observation persists with decision=OBSERVED, empty grant_id, and OPID-01 conflict vs MEDIATED.
    let obs = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-unmed-obs-1".to_string(),
            effect_class: "obs.fs.hash_diff".to_string(),
            exact_target: "src/out_of_band.ts".to_string(),
            input_digest: "3".repeat(64),
            project_id: "proj-c17".to_string(),
            mediation: Some("UNMEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("record unmediated observation");
    assert_eq!(obs.decision, "OBSERVED");
    assert!(obs.grant_id.is_empty());

    let stored_obs = store
        .get_grant_by_operation("op-unmed-obs-1")
        .expect("query grant")
        .expect("stored observation row");
    assert_eq!(stored_obs.mediation, "UNMEDIATED");
    assert_eq!(stored_obs.decision, "OBSERVED");

    let exported = store.export_jsonl(Some("proj-c17")).expect("export jsonl");
    assert!(exported.jsonl.contains("\"mediation\":\"UNMEDIATED\""));
    assert!(exported.jsonl.contains("\"decision\":\"OBSERVED\""));

    let opid_clash = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-unmed-obs-1".to_string(),
            effect_class: "obs.fs.hash_diff".to_string(),
            exact_target: "src/out_of_band.ts".to_string(),
            input_digest: "3".repeat(64),
            project_id: "proj-c17".to_string(),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(opid_clash, EffectError::OperationInputConflict { .. }));

    // OPID-01 principal mismatch also fails closed with OperationInputConflict.
    let principal_clash = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-unmed-obs-1".to_string(),
            effect_class: "obs.fs.hash_diff".to_string(),
            exact_target: "src/out_of_band.ts".to_string(),
            input_digest: "3".repeat(64),
            project_id: "proj-c17".to_string(),
            principal_id: Some("claude:subagent:sub-other".to_string()),
            mediation: Some("UNMEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(principal_clash, EffectError::OperationInputConflict { .. }));

    // 4. Scoped provider.grant.<effect_class> revalidates repeatedly within epoch, fails on epoch bump or tombstone.
    let session_grant = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-acp-sess-grant".to_string(),
            effect_class: "provider.grant.acp.fs.write".to_string(),
            exact_target: "src/edit.ts".to_string(),
            input_digest: "4".repeat(64),
            project_id: "proj-c17".to_string(),
            principal_id: Some("acp:thread-1".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("issue scoped provider grant");
    assert_eq!(session_grant.decision, "ALLOW");

    let repeated = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-acp-repeat-1".to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: "src/edit.ts".to_string(),
            input_digest: "5".repeat(64),
            project_id: "proj-c17".to_string(),
            principal_id: Some("acp:thread-1".to_string()),
            authorization_grant_id: Some(session_grant.grant_id.clone()),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("repeated op authorized via Core-revalidated session grant");
    assert_eq!(repeated.decision, "ALLOW");

    // Wrong fencing epoch rejects the scoped session grant (C-28).
    let stale_epoch_err = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        FencingEpoch::new(2),
        &EffectProposeRequestPayload {
            logical_operation_id: "op-acp-repeat-stale-epoch".to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: "src/edit.ts".to_string(),
            input_digest: "6".repeat(64),
            project_id: "proj-c17".to_string(),
            principal_id: Some("acp:thread-1".to_string()),
            authorization_grant_id: Some(session_grant.grant_id.clone()),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(stale_epoch_err, EffectError::InvalidGrant(_)));

    // Tombstoning the grant revokes it immediately.
    store
        .tombstone_event(
            session_grant.ledger_seq,
            "proj-c17",
            "desktop_host",
            "revoked_session_grant",
            9999,
        )
        .expect("tombstone grant");
    let revoked_err = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            logical_operation_id: "op-acp-repeat-revoked".to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: "src/edit.ts".to_string(),
            input_digest: "7".repeat(64),
            project_id: "proj-c17".to_string(),
            principal_id: Some("acp:thread-1".to_string()),
            authorization_grant_id: Some(session_grant.grant_id),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .unwrap_err();
    assert!(matches!(revoked_err, EffectError::InvalidGrant(_)));

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}
