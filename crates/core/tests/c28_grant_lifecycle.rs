#![forbid(unsafe_code)]

//! C-28 Core grant lifecycle qualification (`SEC-23`, `18 §3`, `PEM-GEN-01..04`).
//!
//! Verifies at the Core ledger/protocol boundary:
//! - `PEM-GEN-01`: mid-session `grant.list` + `grant.revoke` (including active child grants) & `rebuild_projections()` parity
//! - `PEM-GEN-02`: canonical `grant_ttl_ms` binding + expiry refusal after TTL elapses
//! - `PEM-GEN-03`: fencing epoch bump invalidates `session` grants while preserving `A2` `persistent` grants
//! - `PEM-GEN-04`: `once` scope single consumption (`dispatched_count` & child grant reuse refusal)
//! - `18 §3`: `A1`/`A2` WebAuthn requirement for `persistent` scope (refused under `A3` TOTP and raw `effect.propose`)
//! - Live `zain-core` subprocess V1/V2 protocol negotiation and `grant.list` / `grant.revoke` RPCs.

#[path = "support/p256.rs"]
mod support;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};
use support::TestWebAuthnDevice;
use zain_contracts::{
    ApprovalRequestPayload, EffectDispatchRequestPayload, EffectProposeRequestPayload,
    FencingEpoch, GrantListRequestPayload, GrantRevokeRequestPayload, PolicyRuleWire,
    PolicySetRequestPayload, ProtocolEnvelope, ProtocolVersion, RequestEnvelope, RequestFields,
    ResponseEnvelope, Principal, encode_frame, read_frame,
};
use zain_core::approval_crypto::encode_hex;
use zain_core::{
    ApprovalMutationControls, EffectError, LedgerStore, RP_ID_A2_DESKTOP, approval_op,
    approval_op_with_controls, dispatch_effect, list_grants, propose_effect, revoke_grants,
    set_project_policy,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c28-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn sha256_hex_str(raw: &str) -> String {
    let digest: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
    encode_hex(&digest)
}

fn make_manual_shell_policy(store: &mut LedgerStore, project_id: &str) {
    set_project_policy(
        store,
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
    .expect("set manual policy");
}

fn propose_shell(
    store: &mut LedgerStore,
    project_id: &str,
    op_id: &str,
    cmd: &str,
    principal_id: &str,
    scopes: Option<Vec<String>>,
    auth_grant_id: Option<&str>,
    epoch: FencingEpoch,
    root: &Path,
) -> Result<zain_contracts::EffectProposeResponsePayload, EffectError> {
    propose_effect(
        store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: op_id.to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: cmd.to_string(),
            input_digest: sha256_hex_str(cmd),
            principal_id: Some(principal_id.to_string()),
            mission_id: Some("mission-c28".to_string()),
            client_operation_key: None,
            attempt_id: Some("1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            scopes,
            secret_handles: Some(Vec::new()),
            explicit_decision: None,
            authorization_grant_id: auth_grant_id.map(ToString::to_string),
            ttl_ms: None,
            plan_session_id: None,
        },
        "desktop_host",
        Some(root),
    )
}

fn enroll_a2_device(
    store: &mut LedgerStore,
    root: &Path,
    epoch: FencingEpoch,
    cred_id: &str,
) -> TestWebAuthnDevice {
    let mut dev = TestWebAuthnDevice::new(cred_id, RP_ID_A2_DESKTOP, 1);
    let prep = approval_op(
        store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("enroll".to_string()),
            target_level: Some("A2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(root),
    )
    .expect("prepare A2 enroll");
    let reg = dev.build_registration(prep.challenge_base64url.as_deref().unwrap());
    let res = approval_op(
        store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "enroll".to_string(),
            challenge_id: prep.challenge_id,
            new_credential: Some(reg),
            label: Some("C28 A2 Key".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(root),
    )
    .expect("enroll A2");
    assert_eq!(res.active_level, "A2");
    dev
}

fn spawn_core(data_root: &Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--data-root")
        .arg(data_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn zain-core")
}

fn send_frame(child: &mut Child, env: &ProtocolEnvelope) {
    let bytes = encode_frame(env).expect("encode frame");
    let stdin = child.stdin.as_mut().expect("stdin");
    stdin.write_all(&bytes).expect("write frame");
    stdin.flush().expect("flush frame");
}

fn recv_frame(child: &mut Child) -> ProtocolEnvelope {
    read_frame(child.stdout.as_mut().expect("stdout")).expect("read frame")
}

#[test]
fn c28_grant_list_revoke_expiry_epoch_and_a3_persistent_guard() {
    let root = unique_dir("lifecycle");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-c28";
    let principal = "claude:session:s1";
    let epoch1 = FencingEpoch::new(1);
    make_manual_shell_policy(&mut store, project_id);

    let mut a2_dev = enroll_a2_device(&mut store, &root, epoch1, "cred-c28-a2");

    // 18 §3: raw effect.propose MUST NOT mint grant_scope:persistent directly.
    let forged_persistent = propose_shell(
        &mut store,
        project_id,
        "op-forged-persistent",
        "cargo test",
        principal,
        Some(vec!["grant_scope:persistent".to_string()]),
        None,
        epoch1,
        &root,
    )
    .expect_err("raw effect.propose with grant_scope:persistent must be rejected");
    assert!(matches!(forged_persistent, EffectError::InvalidGrant(_)));

    // PEM-GEN-04: once scope grant is consumed by single dispatch and cannot be reused.
    let prop_once = propose_shell(
        &mut store,
        project_id,
        "op-once-1",
        "cargo test",
        principal,
        None,
        None,
        epoch1,
        &root,
    )
    .expect("propose once");
    let prep_once = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_once.proposal_id.clone(),
            scope: Some("once".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare once");
    let assert_once = a2_dev.build_assertion(
        prep_once.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let res_once = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_once.challenge_id,
            assertion: Some(assert_once),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve once");
    assert!(res_once.scoped_grant_id.is_none());
    let once_grant_id = res_once.grant_id.expect("once grant_id");
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: once_grant_id.clone(),
            execution_identity: "exec-once-1".to_string(),
            expected_logical_operation_id: Some("op-once-1".to_string()),
            expected_effect_class: Some("shell.exec".to_string()),
            expected_exact_target: Some("cargo test".to_string()),
            expected_input_digest: Some(sha256_hex_str("cargo test")),
        },
        "desktop_host",
        Some(&root),
    )
    .expect("first once dispatch");
    assert!(
        dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch1,
            &EffectDispatchRequestPayload {
                project_id: project_id.to_string(),
                grant_id: once_grant_id.clone(),
                execution_identity: "exec-once-2".to_string(),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "PEM-GEN-04: once grant cannot dispatch twice"
    );
    assert!(
        propose_shell(
            &mut store,
            project_id,
            "op-once-reuse",
            "cargo test",
            principal,
            None,
            Some(&once_grant_id),
            epoch1,
            &root,
        )
        .is_err(),
        "PEM-GEN-04: dispatched once grant cannot authorize a child operation"
    );

    // PEM-GEN-02: grant_ttl_ms binding, mismatch rejection, and expiry after TTL.
    let prop_ttl = propose_shell(
        &mut store,
        project_id,
        "op-ttl-parent",
        "cargo fmt --check",
        principal,
        None,
        None,
        epoch1,
        &root,
    )
    .expect("propose ttl parent");
    let prep_ttl = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_ttl.proposal_id,
            scope: Some("session".to_string()),
            grant_ttl_ms: Some(120),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare ttl session grant");
    assert!(
        prep_ttl
            .display_text
            .as_deref()
            .unwrap()
            .contains("Grant TTL (ms): 120")
    );
    let assert_ttl = a2_dev.build_assertion(
        prep_ttl.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch1,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: prep_ttl.challenge_id.clone(),
                grant_ttl_ms: Some(5_000),
                assertion: Some(assert_ttl.clone()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "APR-02: mismatched grant_ttl_ms on resolve must fail"
    );
    let res_ttl = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_ttl.challenge_id,
            grant_ttl_ms: Some(120),
            assertion: Some(assert_ttl),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve ttl grant");
    let scoped_ttl_id = res_ttl.scoped_grant_id.expect("scoped ttl grant");
    let child_before_exp = propose_shell(
        &mut store,
        project_id,
        "op-ttl-child-fresh",
        "cargo fmt --check",
        principal,
        None,
        Some(&scoped_ttl_id),
        epoch1,
        &root,
    )
    .expect("child before grant_ttl_ms expiry succeeds");
    assert_eq!(child_before_exp.decision, "ALLOW");

    std::thread::sleep(std::time::Duration::from_millis(180));
    let child_after_exp = propose_shell(
        &mut store,
        project_id,
        "op-ttl-child-expired",
        "cargo fmt --check",
        principal,
        None,
        Some(&scoped_ttl_id),
        epoch1,
        &root,
    )
    .expect_err("PEM-GEN-02: expired standing grant must be refused");
    assert!(matches!(child_after_exp, EffectError::InvalidGrant(_)));

    // Mint both a session grant and an A2 persistent grant for PEM-GEN-01 / PEM-GEN-03.
    let prop_sess = propose_shell(
        &mut store,
        project_id,
        "op-sess-parent",
        "cargo clippy",
        principal,
        None,
        None,
        epoch1,
        &root,
    )
    .expect("propose sess");
    let prep_sess = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_sess.proposal_id,
            scope: Some("session".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare sess");
    let assert_sess = a2_dev.build_assertion(
        prep_sess.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let sess_grant_id = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_sess.challenge_id,
            assertion: Some(assert_sess),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve sess")
    .scoped_grant_id
    .expect("session grant");

    let prop_pers = propose_shell(
        &mut store,
        project_id,
        "op-pers-parent",
        "cargo build",
        principal,
        None,
        None,
        epoch1,
        &root,
    )
    .expect("propose persistent");
    let prep_pers = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_pers.proposal_id,
            scope: Some("persistent".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare persistent A2");
    let assert_pers = a2_dev.build_assertion(
        prep_pers.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let pers_grant_id = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch1,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_pers.challenge_id,
            assertion: Some(assert_pers),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve persistent A2")
    .scoped_grant_id
    .expect("persistent grant");

    // grant.list scope="persistent" returns only persistent grant with A2 level.
    let listed_pers = list_grants(
        &store,
        epoch1,
        &GrantListRequestPayload {
            project_id: Some(project_id.to_string()),
            scope: Some("persistent".to_string()),
            include_revoked: Some(false),
        },
    )
    .expect("list persistent grants");
    assert_eq!(listed_pers.grants.len(), 1);
    assert_eq!(listed_pers.grants[0].grant_id, pers_grant_id);
    assert_eq!(listed_pers.grants[0].scope, "persistent");
    assert_eq!(listed_pers.grants[0].approval_level.as_deref(), Some("A2"));
    assert!(!listed_pers.grants[0].revoked);

    // Propose an un-dispatched child in epoch1 to verify [P2]#6 stale fencing_epoch rejection at dispatch_effect.
    let undispatched_epoch1_op = propose_shell(
        &mut store,
        project_id,
        "op-once-stale-epoch-dispatch",
        "cargo build",
        principal,
        None,
        Some(&pers_grant_id),
        epoch1,
        &root,
    )
    .expect("propose epoch1 op grant before bump");

    // PEM-GEN-03: Fencing epoch bump invalidates session grant, preserves A2 persistent grant,
    // and rejects dispatching prior-epoch un-dispatched grants.
    let epoch2 = epoch1.bump();
    let stale_dispatch_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch2,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: undispatched_epoch1_op.grant_id,
            execution_identity: "exec-stale-epoch".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("PEM-GEN-03: undispatched grant from prior epoch must not dispatch in new epoch");
    assert!(matches!(stale_dispatch_err, EffectError::InvalidGrant(_)));

    let stale_sess_err = propose_shell(
        &mut store,
        project_id,
        "op-sess-stale-epoch",
        "cargo clippy",
        principal,
        None,
        Some(&sess_grant_id),
        epoch2,
        &root,
    )
    .expect_err("PEM-GEN-03: session grant must fail after fencing_epoch bump");
    assert!(matches!(stale_sess_err, EffectError::InvalidGrant(_)));

    let pers_across_epoch = propose_shell(
        &mut store,
        project_id,
        "op-pers-child-epoch2",
        "cargo build",
        principal,
        None,
        Some(&pers_grant_id),
        epoch2,
        &root,
    )
    .expect("A2 persistent grant survives fencing epoch bump");
    assert_eq!(pers_across_epoch.decision, "ALLOW");

    // Propose a 2-hop un-dispatched descendant chain (pers -> child -> grandchild) BEFORE revocation
    // to verify transitive closure in grant.revoke ([P2]#7d).
    let undispatched_child = propose_shell(
        &mut store,
        project_id,
        "op-pers-child-pre-revoke",
        "cargo build",
        principal,
        None,
        Some(&pers_grant_id),
        epoch2,
        &root,
    )
    .expect("child before revoke");
    let undispatched_grandchild = propose_shell(
        &mut store,
        project_id,
        "op-pers-grandchild-pre-revoke",
        "cargo build",
        principal,
        None,
        Some(&undispatched_child.grant_id),
        epoch2,
        &root,
    )
    .expect("grandchild before revoke");

    // PEM-GEN-01: Revoke persistent grant via grant.revoke -> blocks new children + transitive un-dispatched children + survives rebuild_projections.
    let revoke_res = revoke_grants(
        &mut store,
        epoch2,
        &GrantRevokeRequestPayload {
            project_id: Some(project_id.to_string()),
            grant_id: Some(pers_grant_id.clone()),
            principal_id: None,
            reason: Some("user_revoked_in_settings".to_string()),
        },
        "desktop_host",
    )
    .expect("revoke persistent grant");
    assert!(revoke_res.ledger_seq.is_some());
    assert!(
        revoke_res
            .revoked_grants
            .iter()
            .any(|g| g.grant_id == pers_grant_id && g.revoked)
    );
    assert!(
        list_grants(
            &store,
            epoch2,
            &GrantListRequestPayload {
                project_id: Some(project_id.to_string()),
                scope: Some("persistent".to_string()),
                include_revoked: Some(false),
            },
        )
        .expect("list active persistent")
        .grants
        .is_empty()
    );
    assert!(
        propose_shell(
            &mut store,
            project_id,
            "op-pers-child-after-revoke",
            "cargo build",
            principal,
            None,
            Some(&pers_grant_id),
            epoch2,
            &root,
        )
        .is_err(),
        "PEM-GEN-01: revoked persistent grant must fail new proposals"
    );
    assert!(
        dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch2,
            &EffectDispatchRequestPayload {
                project_id: project_id.to_string(),
                grant_id: undispatched_child.grant_id,
                execution_identity: "exec-pre-revoke".to_string(),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "PEM-GEN-01: revoked parent must also revoke un-dispatched child grants"
    );
    assert!(
        dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch2,
            &EffectDispatchRequestPayload {
                project_id: project_id.to_string(),
                grant_id: undispatched_grandchild.grant_id,
                execution_identity: "exec-pre-revoke-2hop".to_string(),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "PEM-GEN-01 / [P2]#7d: revoked root must transitively revoke 2-hop grandchild grants"
    );

    drop(store);
    let mut reopened = LedgerStore::open(&root).expect("reopen");
    reopened.rebuild_projections().expect("rebuild projections");
    assert!(
        reopened
            .get_grant_by_id(&pers_grant_id)
            .expect("query grant")
            .expect("grant present")
            .revoked,
        "grant.revoked must persist across rebuild_projections()"
    );

    // 18 §3: Downgrade to A3 TOTP -> scope="persistent" must be refused.
    let prep_totp = approval_op(
        &mut reopened,
        ProtocolVersion::V2,
        epoch2,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("credential_add".to_string()),
            credential_kind: Some("totp".to_string()),
            label: Some("Phone TOTP".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare totp");
    let assert_totp_add = a2_dev.build_assertion(
        prep_totp.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    approval_op(
        &mut reopened,
        ProtocolVersion::V2,
        epoch2,
        &ApprovalRequestPayload {
            op: "credential_add".to_string(),
            challenge_id: prep_totp.challenge_id,
            credential_kind: Some("totp".to_string()),
            assertion: Some(assert_totp_add),
            label: Some("Phone TOTP".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("add totp");
    let prep_a3_switch = approval_op(
        &mut reopened,
        ProtocolVersion::V2,
        epoch2,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("set_level".to_string()),
            target_level: Some("A3".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare set_level A3");
    let assert_a3_switch = a2_dev.build_assertion(
        prep_a3_switch.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let set_a3 = approval_op(
        &mut reopened,
        ProtocolVersion::V2,
        epoch2,
        &ApprovalRequestPayload {
            op: "set_level".to_string(),
            challenge_id: prep_a3_switch.challenge_id,
            target_level: Some("A3".to_string()),
            assertion: Some(assert_a3_switch),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("switch to A3");
    assert_eq!(set_a3.active_level, "A3");

    let prop_under_a3 = propose_shell(
        &mut reopened,
        project_id,
        "op-a3-pers-attempt",
        "cargo run",
        principal,
        None,
        None,
        epoch2,
        &root,
    )
    .expect("propose under A3");
    let a3_pers_err = approval_op(
        &mut reopened,
        ProtocolVersion::V2,
        epoch2,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_under_a3.proposal_id,
            scope: Some("persistent".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("18 §3: active level A3 cannot mint persistent grants");
    assert!(matches!(a3_pers_err, EffectError::InvalidGrant(_)));

    drop(reopened);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn c28_wire_protocol_v1_rejects_and_v2_serves_grant_list_and_revoke() {
    let root = unique_dir("wire");

    // V1 must reject V2-only GrantList (process fails closed without serving grant.list).
    {
        let v1_root = unique_dir("wire-v1");
        let mut v1_child = spawn_core(&v1_root);
        send_frame(
            &mut v1_child,
            &ProtocolEnvelope::Request(RequestEnvelope::GrantList(RequestFields {
                protocol_version: ProtocolVersion::V1,
                principal: Principal::DesktopHost,
                launch_id: 1,
                fencing_epoch: None,
                request_id: 1,
                payload: GrantListRequestPayload::default(),
            })),
        );
        drop(v1_child.stdin.take());
        let status = v1_child.wait().expect("wait v1 child");
        assert!(!status.success(), "V1 grant.list must fail closed");
        let _ = std::fs::remove_dir_all(&v1_root);
    }

    let mut child = spawn_core(&root);

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 1,
            payload: Default::default(),
        })),
    );
    let epoch = match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => f.payload.fencing_epoch,
        other => panic!("unexpected version: {other:?}"),
    };

    // Create a session grant over V2, list it, and revoke it via grant.revoke.
    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 2,
            payload: EffectProposeRequestPayload {
                project_id: "proj-wire".to_string(),
                logical_operation_id: "op-wire-sess".to_string(),
                effect_class: "provider.grant.fs.write".to_string(),
                exact_target: "src/main.ts".to_string(),
                input_digest: sha256_hex_str("wire"),
                principal_id: Some("codex:session:s-wire".to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("auto".to_string()),
                explicit_decision: Some("ALLOW".to_string()),
                ..Default::default()
            },
        })),
    );
    let grant_id = match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(f)) => {
            assert_eq!(f.payload.decision, "ALLOW");
            f.payload.grant_id
        }
        other => panic!("expected propose response, got {other:?}"),
    };

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::GrantList(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 3,
            payload: GrantListRequestPayload {
                project_id: Some("proj-wire".to_string()),
                scope: Some("session".to_string()),
                include_revoked: Some(false),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::GrantList(f)) => {
            assert_eq!(f.payload.grants.len(), 1);
            assert_eq!(f.payload.grants[0].grant_id, grant_id);
        }
        other => panic!("expected grant.list response, got {other:?}"),
    }

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::GrantRevoke(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 4,
            payload: GrantRevokeRequestPayload {
                project_id: Some("proj-wire".to_string()),
                grant_id: Some(grant_id.clone()),
                principal_id: None,
                reason: Some("wire_revoke".to_string()),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::GrantRevoke(f)) => {
            assert_eq!(f.payload.revoked_grants.len(), 1);
            assert_eq!(f.payload.revoked_grants[0].grant_id, grant_id);
            assert!(f.payload.revoked_grants[0].revoked);
        }
        other => panic!("expected grant.revoke response, got {other:?}"),
    }

    drop(child.stdin.take());
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn c28_subagent_principal_rejects_session_and_persistent_scopes_but_allows_once() {
    let root = unique_dir("subagent-scope");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-c28-subagent";
    let epoch = FencingEpoch::new(1);
    make_manual_shell_policy(&mut store, project_id);
    let mut a2_dev = enroll_a2_device(&mut store, &root, epoch, "cred-c28-subagent-a2");

    for (idx, principal) in ["claude:subagent:worker-1", "subagent:worker-2"]
        .into_iter()
        .enumerate()
    {
        let prop = propose_shell(
            &mut store,
            project_id,
            &format!("op-subagent-{idx}"),
            "git status",
            principal,
            None,
            None,
            epoch,
            &root,
        )
        .expect("propose subagent shell");

        for disallowed_scope in ["session", "persistent"] {
            let err = approval_op(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &ApprovalRequestPayload {
                    op: "prepare".to_string(),
                    op_kind: Some("approve".to_string()),
                    proposal_id: prop.proposal_id.clone(),
                    scope: Some(disallowed_scope.to_string()),
                    ..Default::default()
                },
                "desktop_host",
                Some(&root),
            )
            .expect_err("Wave2C4-P3: subagent principal must reject non-once scope");
            assert!(matches!(err, EffectError::InvalidGrant(_)));
        }

        let prep_once = approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "prepare".to_string(),
                op_kind: Some("approve".to_string()),
                proposal_id: prop.proposal_id.clone(),
                scope: Some("once".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("prepare once scope for subagent");

        // Defense in depth: op_resolve must also refuse non-once effective scope even if drop_scope_from_challenge is set.
        let assert_once = a2_dev.build_assertion(
            prep_once.challenge_base64url.as_deref().unwrap(),
            None,
            None,
            true,
        );
        let tampered_err = approval_op_with_controls(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: prep_once.challenge_id,
                scope: Some("session".to_string()),
                assertion: Some(assert_once.clone()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
            &ApprovalMutationControls {
                drop_scope_from_challenge: true,
                ..ApprovalMutationControls::STRICT
            },
        )
        .expect_err("op_resolve must reject non-once scope for subagent principals");
        assert!(matches!(tampered_err, EffectError::InvalidGrant(_)));

        // Re-prepare cleanly (previous failed after check before mark-used? Still generate fresh assertion on valid challenge).
        let prep_valid = approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "prepare".to_string(),
                op_kind: Some("approve".to_string()),
                proposal_id: prop.proposal_id.clone(),
                scope: Some("once".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("prepare valid once scope");
        let valid_assertion = a2_dev.build_assertion(
            prep_valid.challenge_base64url.as_deref().unwrap(),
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
                challenge_id: prep_valid.challenge_id,
                scope: Some("once".to_string()),
                assertion: Some(valid_assertion),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("resolve once scope for subagent");
        assert_eq!(resolved.scope.as_deref(), Some("once"));
    }

    // IRP-1 [P1] #1a/#1b: direct effect.propose MUST refuse subagent session/standing grants even under skip/auto modes.
    for subagent_principal in ["subagent:worker-2", "acp:session:t1:subagent:worker-3"] {
        let session_scope_err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("op-dir-sess-{subagent_principal}"),
                effect_class: "fs.write".to_string(),
                exact_target: "src/lib.rs".to_string(),
                input_digest: sha256_hex_str("src/lib.rs"),
                principal_id: Some(subagent_principal.to_string()),
                mission_id: Some("mission-c28".to_string()),
                client_operation_key: None,
                attempt_id: Some("1".to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("skip".to_string()),
                scopes: Some(vec!["grant_scope:session".to_string()]),
                secret_handles: Some(Vec::new()),
                explicit_decision: Some("ALLOW".to_string()),
                authorization_grant_id: None,
                ttl_ms: None,
                plan_session_id: None,
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("subagent effect.propose with grant_scope:session must fail");
        assert!(matches!(session_scope_err, EffectError::InvalidGrant(_)));

        let standing_grant_err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("op-dir-stand-{subagent_principal}"),
                effect_class: "provider.grant.shell.exec".to_string(),
                exact_target: "git status".to_string(),
                input_digest: sha256_hex_str("git status"),
                principal_id: Some(subagent_principal.to_string()),
                mission_id: Some("mission-c28".to_string()),
                client_operation_key: None,
                attempt_id: Some("1".to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("skip".to_string()),
                scopes: None,
                secret_handles: Some(Vec::new()),
                explicit_decision: None,
                authorization_grant_id: None,
                ttl_ms: None,
                plan_session_id: None,
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("subagent effect.propose with provider.grant.* must fail");
        assert!(matches!(standing_grant_err, EffectError::InvalidGrant(_)));
    }

    // IRP-1 [P1] #1c: wildcard "*" persistent provider grant must NOT match "subagent:*" or ":subagent:".
    let prop_wildcard = propose_shell(
        &mut store,
        project_id,
        "op-wildcard-pers",
        "cargo check",
        "*",
        None,
        None,
        epoch,
        &root,
    )
    .expect("propose wildcard parent");
    let prep_wildcard = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_wildcard.proposal_id,
            scope: Some("persistent".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare wildcard persistent");
    let assert_wildcard = a2_dev.build_assertion(
        prep_wildcard.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let wildcard_grant_id = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_wildcard.challenge_id,
            scope: Some("persistent".to_string()),
            assertion: Some(assert_wildcard),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve wildcard persistent")
    .scoped_grant_id
    .expect("wildcard scoped grant id");

    let non_subagent_allowed = propose_shell(
        &mut store,
        project_id,
        "op-wildcard-non-sub",
        "cargo check",
        "claude:session:allowed",
        None,
        Some(&wildcard_grant_id),
        epoch,
        &root,
    )
    .expect("non-subagent session may use wildcard persistent grant");
    assert_eq!(non_subagent_allowed.decision, "ALLOW");

    for subagent_caller in ["subagent:worker-2", "claude:subagent:worker-1"] {
        let sub_err = propose_shell(
            &mut store,
            project_id,
            &format!("op-wildcard-refused-{subagent_caller}"),
            "cargo check",
            subagent_caller,
            None,
            Some(&wildcard_grant_id),
            epoch,
            &root,
        )
        .expect_err("subagent caller must NEVER inherit wildcard persistent provider grant");
        assert!(matches!(sub_err, EffectError::InvalidGrant(_)));
    }

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}
