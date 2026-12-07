#![forbid(unsafe_code)]

//! C-13 WebAuthn / TOTP approval & recovery verification (`17 §4`, `SEC-04`, `T3`, `T6`, `APR-01..09`, `CLM-02`).

#[path = "support/p256.rs"]
mod support;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use support::TestWebAuthnDevice;
use zain_contracts::{
    ApprovalRequestPayload, EffectDispatchRequestPayload, EffectProposeRequestPayload,
    FencingEpoch, PolicyRuleWire, PolicySetRequestPayload, ProtocolVersion,
};
use zain_core::approval_crypto::{decode_base32, encode_hex, totp_code_for_step};
use zain_core::{
    ApprovalLevel, ApprovalMutationControls, CLAIM_TEMPLATE_A1, CLAIM_TEMPLATE_A2,
    CLAIM_TEMPLATE_A3, EffectError, LedgerStore, RP_ID_A1_CORE, RP_ID_A2_DESKTOP, approval_op,
    approval_op_with_controls, dispatch_effect, propose_effect, set_project_policy,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c13-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn sha256_hex_str(raw: &str) -> String {
    let digest: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
    encode_hex(&digest)
}

fn make_manual_policy(store: &mut LedgerStore, project_id: &str) {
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
    explicit: Option<&str>,
    auth_grant: Option<&str>,
    epoch: FencingEpoch,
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
            principal_id: Some("acp:session:t1".to_string()),
            mission_id: Some("t1".to_string()),
            client_operation_key: None,
            attempt_id: Some("1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            scopes: Some(vec!["shell:run".to_string()]),
            secret_handles: Some(Vec::new()),
            explicit_decision: explicit.map(ToString::to_string),
            authorization_grant_id: auth_grant.map(ToString::to_string),
            ttl_ms: None,
            plan_session_id: None,
        },
        "desktop_host",
        None,
    )
}

#[test]
fn c13_apr01_rejects_caller_display_text_and_binds_canonical_challenge() {
    // APR-01: Untrusted caller cannot supply display_text on wire (serde deny_unknown_fields).
    let injected = r#"{"op":"prepare","op_kind":"enroll","display_text":"Spoofed safe text"}"#;
    let parsed: Result<ApprovalRequestPayload, _> = serde_json::from_str(injected);
    assert!(
        parsed.is_err(),
        "ApprovalRequestPayload must reject caller-supplied display_text (APR-01)"
    );

    let root = unique_dir("apr01");
    let mut store = LedgerStore::open(&root).expect("open store");
    let epoch = FencingEpoch::new(1);

    // Core generates deterministic display_text and SHA-256 digest during prepare.
    let prep = approval_op(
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
    .expect("prepare enroll");

    let display_text = prep.display_text.expect("display_text from Core");
    let digest = prep.display_text_digest.expect("display_text_digest from Core");
    assert_eq!(digest, sha256_hex_str(&display_text));
    assert!(display_text.contains("ZAIN CORE APPROVAL CREDENTIAL"));
    assert_eq!(prep.rp_id.as_deref(), Some(RP_ID_A2_DESKTOP));
}

#[test]
fn c13_t3_webauthn_enrollment_challenge_binding_replay_up_and_mutation_controls() {
    let root = unique_dir("t3");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-c13-t3";
    make_manual_policy(&mut store, project_id);
    let epoch = FencingEpoch::new(1);

    // Unenrolled Core permits legacy explicit_decision=ALLOW (dev compatibility).
    let legacy = propose_shell(
        &mut store,
        project_id,
        "op-legacy-unenrolled",
        "echo legacy",
        Some("ALLOW"),
        None,
        epoch,
    )
    .expect("unenrolled explicit ALLOW works");
    assert_eq!(legacy.decision, "ALLOW");

    // Enroll A2 WebAuthn device.
    let mut device = TestWebAuthnDevice::new("cred-a2-1", RP_ID_A2_DESKTOP, 1);
    let prep_enroll = approval_op(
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
    .expect("prepare enroll");
    let enroll_reg = device.build_registration(
        prep_enroll
            .challenge_base64url
            .as_deref()
            .expect("enroll challenge"),
    );
    let enrolled = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "enroll".to_string(),
            challenge_id: prep_enroll.challenge_id.clone(),
            new_credential: Some(enroll_reg),
            label: Some("Primary Device".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("enroll A2");
    assert!(enrolled.enrolled);
    assert_eq!(enrolled.active_level, "A2");
    assert_eq!(enrolled.claim_template, CLAIM_TEMPLATE_A2);
    let recovery_code = enrolled.recovery_code.expect("recovery code issued");

    // T3: Once enrolled, raw explicit_decision=ALLOW is refused by Core!
    let raw_allow_err = propose_shell(
        &mut store,
        project_id,
        "op-raw-allow-blocked",
        "echo pwned",
        Some("ALLOW"),
        None,
        epoch,
    )
    .expect_err("T3 must block raw explicit ALLOW once enrolled");
    assert!(matches!(raw_allow_err, EffectError::InvalidGrant(_)));

    // Propose real action -> returns REQUIRE_APPROVAL with proposal_id.
    let prop1 = propose_shell(
        &mut store,
        project_id,
        "op-real-1",
        "cargo build",
        None,
        None,
        epoch,
    )
    .expect("propose real");
    assert_eq!(prop1.decision, "REQUIRE_APPROVAL");
    let pid1 = prop1.proposal_id.clone().expect("proposal_id present");

    // Prepare approval challenge bound to proposal_id + scope="once".
    let prep1 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: Some(pid1.clone()),
            decision: Some("ALLOW".to_string()),
            scope: Some("once".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare approve");
    let cid1 = prep1.challenge_id.clone().expect("cid1");
    let cb64_1 = prep1.challenge_base64url.clone().expect("cb64_1");

    // Wrong RP origin refused.
    let bad_origin = device.build_assertion(&cb64_1, Some("https://evil.example"), None, true);
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: Some(cid1.clone()),
                assertion: Some(bad_origin),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "wrong WebAuthn origin must fail"
    );

    // UP=0 (no user presence) refused strictly by STRICT, bypassed only under mutant control.
    let no_up = device.build_assertion(&cb64_1, None, None, false);
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: Some(cid1.clone()),
                assertion: Some(no_up),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "A2 approval without user presence (UP=0) must fail (SEC-04)"
    );

    // APR-02: Trying to upgrade scope from "once" -> "session" on resolve fails under STRICT...
    let good_assert1 = device.build_assertion(&cb64_1, None, None, true);
    let scope_swap_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid1.clone()),
            scope: Some("session".to_string()),
            assertion: Some(good_assert1.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("scope mismatch against signed challenge must fail (APR-02)");
    assert!(matches!(scope_swap_err, EffectError::InvalidGrant(_)));

    // Swap proposal_id on resolve must also fail.
    let pid_swap_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid1.clone()),
            proposal_id: Some("nonallow-999999".to_string()),
            assertion: Some(good_assert1.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("proposal_id mismatch must fail");
    assert!(matches!(pid_swap_err, EffectError::InvalidGrant(_)));

    // Valid resolve succeeds, mints grant_id, and records A2 claim template.
    let resolved1 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid1.clone()),
            proposal_id: Some(pid1.clone()),
            assertion: Some(good_assert1.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("valid resolve succeeds");
    assert_eq!(resolved1.verified_level.as_deref(), Some("A2"));
    assert_eq!(resolved1.claim_template, CLAIM_TEMPLATE_A2);
    let grant_id1 = resolved1.grant_id.clone().expect("minted grant_id");

    // Dispatch succeeds once!
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: grant_id1,
            execution_identity: "exec-1".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("dispatch granted operation");

    // Replaying the same challenge_id is refused.
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: Some(cid1),
                assertion: Some(good_assert1),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "replayed challenge must fail"
    );

    // Isolation check 1: drop_scope_from_challenge ALONE (with REAL P-256 signature) escalates once -> session.
    let prop2 = propose_shell(&mut store, project_id, "op-real-2", "cargo test", None, None, epoch)
        .expect("propose 2");
    let pid2 = prop2.proposal_id.expect("pid2");
    let drop_scope_ctrl = ApprovalMutationControls {
        drop_scope_from_challenge: true,
        ..ApprovalMutationControls::STRICT
    };
    let prep2 = approval_op_with_controls(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: Some(pid2.clone()),
            decision: Some("ALLOW".to_string()),
            scope: Some("once".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        &drop_scope_ctrl,
    )
    .expect("prepare 2");
    let cid2 = prep2.challenge_id.clone().expect("cid2");
    let cb64_2 = prep2.challenge_base64url.clone().expect("cb64_2");
    let real_assert_2 = device.build_assertion(&cb64_2, None, None, true);

    let mutant_resolve = approval_op_with_controls(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid2),
            proposal_id: Some(pid2),
            scope: Some("session".to_string()),
            assertion: Some(real_assert_2),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        &drop_scope_ctrl,
    )
    .expect("drop_scope_from_challenge alone escalates with real P-256 signature");
    assert!(mutant_resolve.scoped_grant_id.is_some());

    // Isolation check 2: Stale fencing epoch fails under STRICT, succeeds ONLY with skip_epoch_check ALONE + real P-256 signature.
    let prop3 = propose_shell(&mut store, project_id, "op-real-3", "cargo clippy", None, None, epoch)
        .expect("propose 3");
    let pid3 = prop3.proposal_id.expect("pid3");
    let prep3 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: Some(pid3.clone()),
            decision: Some("ALLOW".to_string()),
            scope: Some("once".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare 3");
    let cid3 = prep3.challenge_id.clone().expect("cid3");
    let cb64_3 = prep3.challenge_base64url.clone().expect("cb64_3");
    let stale_epoch = epoch.bump();
    let assert_stale = device.build_assertion(&cb64_3, None, None, true);
    let stale_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        stale_epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid3.clone()),
            proposal_id: Some(pid3.clone()),
            assertion: Some(assert_stale),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("STRICT must refuse resolve under bumped fencing epoch");
    assert!(matches!(stale_err, EffectError::InvalidGrant(_)));

    let assert_stale_mutant = device.build_assertion(&cb64_3, None, None, true);
    approval_op_with_controls(
        &mut store,
        ProtocolVersion::V2,
        stale_epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: Some(cid3),
            proposal_id: Some(pid3),
            assertion: Some(assert_stale_mutant),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        &ApprovalMutationControls {
            skip_epoch_check: true,
            ..ApprovalMutationControls::STRICT
        },
    )
    .expect("skip_epoch_check alone bypasses epoch check with real P-256 signature");

    // Wave 2B-2b P2 #2 + T6: inspect exported JSONL has NO raw recovery code leak!
    let exported = store.export_jsonl(None).expect("export jsonl");
    assert!(
        !exported.jsonl.contains(&recovery_code),
        "T6: recovery_code plaintext must NEVER appear in exported JSONL"
    );
}

#[test]
fn c13_apr03_expiry_and_apr04_recovery_and_apr05_09_levels_totp_t6() {
    let root = unique_dir("levels");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-c13-levels";
    make_manual_policy(&mut store, project_id);
    let mut epoch = FencingEpoch::new(1);

    // 1. Enroll A1 device (Core window RP `zain-approve.core`).
    let mut a1_dev = TestWebAuthnDevice::new("cred-a1-1", RP_ID_A1_CORE, 11);
    let mut a2_dev = TestWebAuthnDevice::new("cred-a2-extra", RP_ID_A2_DESKTOP, 22);

    let prep_e = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("enroll".to_string()),
            target_level: Some("A1".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare A1 enroll");
    let reg_a1 = a1_dev.build_registration(prep_e.challenge_base64url.as_deref().unwrap());
    let enroll_res = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "enroll".to_string(),
            challenge_id: prep_e.challenge_id,
            new_credential: Some(reg_a1),
            label: Some("A1 Core Key".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("enroll A1");
    assert_eq!(enroll_res.active_level, "A1");
    assert_eq!(enroll_res.claim_template, CLAIM_TEMPLATE_A1);
    let rec1 = enroll_res.recovery_code.expect("recovery code 1");

    // 2. APR-03: short 1s challenge expires; STRICT rejects, skip_expiry_check mutant passes!
    let p_exp = propose_shell(&mut store, project_id, "op-exp", "echo exp", None, None, epoch)
        .expect("propose exp");
    let prep_exp = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_exp.proposal_id.clone(),
            ttl_ms: Some(1_000),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare 1s challenge");
    std::thread::sleep(std::time::Duration::from_millis(1_150));
    let assert_exp = a1_dev.build_assertion(prep_exp.challenge_base64url.as_deref().unwrap(), None, None, true);
    let exp_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_exp.challenge_id.clone(),
            assertion: Some(assert_exp.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("expired challenge must be refused (APR-03)");
    assert!(matches!(exp_err, EffectError::InvalidGrant(_)));

    // Mutation control proves expiry guard actively blocked it:
    approval_op_with_controls(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_exp.challenge_id,
            assertion: Some(assert_exp),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        &ApprovalMutationControls {
            skip_expiry_check: true,
            ..ApprovalMutationControls::STRICT
        },
    )
    .expect("skip_expiry_check mutant bypasses expired challenge");

    // 3. APR-05: credential_add TOTP (A3) requires current WebAuthn assertion and issues secret kept out of JSONL (`T6`).
    let prep_add_totp = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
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
    .expect("prepare add totp");
    let assert_add_totp = a1_dev.build_assertion(
        prep_add_totp.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let totp_added = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "credential_add".to_string(),
            challenge_id: prep_add_totp.challenge_id,
            credential_kind: Some("totp".to_string()),
            assertion: Some(assert_add_totp),
            label: Some("Phone TOTP".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("add totp");
    let totp_b32 = totp_added.totp_secret_base32.expect("totp base32 returned to setup");
    let totp_id = totp_added.credential_id.expect("totp credential id");
    let totp_raw = decode_base32(&totp_b32).expect("valid base32");

    // 4. Add A2 WebAuthn credential so we have A1, A2, and A3 credentials.
    let prep_add_a2 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("credential_add".to_string()),
            target_level: Some("A2".to_string()),
            credential_kind: Some("webauthn".to_string()),
            label: Some("Desktop Passkey".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare add a2");
    let assert_add_a2 = a1_dev.build_assertion(
        prep_add_a2.challenge_base64url.as_deref().unwrap(),
        None,
        None,
        true,
    );
    let reg_a2 = a2_dev.build_registration(prep_add_a2.challenge_base64url.as_deref().unwrap());
    let added_a2 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "credential_add".to_string(),
            challenge_id: prep_add_a2.challenge_id,
            target_level: Some("A2".to_string()),
            credential_kind: Some("webauthn".to_string()),
            assertion: Some(assert_add_a2),
            new_credential: Some(reg_a2),
            label: Some("Desktop Passkey".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("add a2 passkey");
    assert_eq!(added_a2.credentials.len(), 3);

    // 5. APR-09: Downgrading from A1 -> A3 with an A2 assertion fails; must assert at current level A1!
    let prep_down = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("set_level".to_string()),
            target_level: Some("A3".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare downgrade");
    let cb64_down = prep_down.challenge_base64url.as_deref().unwrap().to_string();

    let wrong_level_assert = a2_dev.build_assertion(&cb64_down, None, None, true);
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "set_level".to_string(),
                challenge_id: prep_down.challenge_id.clone(),
                target_level: Some("A3".to_string()),
                assertion: Some(wrong_level_assert),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "APR-09: downgrade A1->A3 must refuse lower-level A2 assertion"
    );

    let current_level_assert = a1_dev.build_assertion(&cb64_down, None, None, true);
    let downgraded = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "set_level".to_string(),
            challenge_id: prep_down.challenge_id,
            target_level: Some("A3".to_string()),
            assertion: Some(current_level_assert),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("downgrade A1->A3 with A1 assertion succeeds");
    assert_eq!(downgraded.active_level, "A3");
    assert_eq!(downgraded.downgraded_from.as_deref(), Some("A1"));
    assert_eq!(downgraded.claim_template, CLAIM_TEMPLATE_A3);

    // 6. APR-07 & APR-08 & CLM-02: Approve at A3 with 6-digit TOTP -> succeeds + replay blocked in same step!
    let p_a3_1 = propose_shell(&mut store, project_id, "op-a3-1", "echo totp1", None, None, epoch)
        .expect("propose a3 1");
    let prep_a3_1 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_a3_1.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare a3 1");
    assert!(
        prep_a3_1.claim_template.contains("No device-bound user presence")
            && prep_a3_1.claim_template == CLAIM_TEMPLATE_A3
    );

    let step = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        / 30;
    let code = totp_code_for_step(&totp_raw, step, 6);
    let res_a3_1 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_a3_1.challenge_id,
            totp_code: Some(code.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("A3 TOTP approve succeeds");
    assert_eq!(res_a3_1.verified_level.as_deref(), Some("A3"));
    assert_eq!(res_a3_1.claim_template, CLAIM_TEMPLATE_A3);

    // Replay same TOTP code on second proposal -> REFUSED!
    let p_a3_2 = propose_shell(&mut store, project_id, "op-a3-2", "echo totp2", None, None, epoch)
        .expect("propose a3 2");
    let prep_a3_2 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_a3_2.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare a3 2");
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: prep_a3_2.challenge_id,
                totp_code: Some(code),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "reused TOTP code in same window must fail"
    );

    // 7. Upgrade A3 -> A1 via WebAuthn assertion, then APR-06 credential_remove(totp_id).
    let prep_up = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("set_level".to_string()),
            target_level: Some("A1".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare upgrade to A1");
    let assert_up = a1_dev.build_assertion(prep_up.challenge_base64url.as_deref().unwrap(), None, None, true);
    let upgraded = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "set_level".to_string(),
            challenge_id: prep_up.challenge_id,
            target_level: Some("A1".to_string()),
            assertion: Some(assert_up),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("upgrade A3->A1");
    assert_eq!(upgraded.active_level, "A1");
    assert_eq!(upgraded.downgraded_from, None);

    let prep_rm = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("credential_remove".to_string()),
            credential_id: Some(totp_id.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare remove totp");
    let assert_rm = a1_dev.build_assertion(prep_rm.challenge_base64url.as_deref().unwrap(), None, None, true);
    let removed = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "credential_remove".to_string(),
            challenge_id: prep_rm.challenge_id,
            credential_id: Some(totp_id),
            assertion: Some(assert_rm),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("remove totp");
    assert_eq!(removed.credentials.len(), 2);

    // 8. APR-04 & P2 #1: Wrong recovery code fails; real recovery revokes grants + bumps fencing_epoch + sets 7d banner!
    let p_pre_rec = propose_shell(&mut store, project_id, "op-pre-rec", "echo pre", None, None, epoch)
        .expect("propose pre recovery");
    let prep_pre_rec = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_pre_rec.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare pre rec");
    let assert_pre_rec = a1_dev.build_assertion(prep_pre_rec.challenge_base64url.as_deref().unwrap(), None, None, true);
    let pre_rec_grant = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_pre_rec.challenge_id,
            assertion: Some(assert_pre_rec),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve pre rec")
    .grant_id
    .expect("grant pre rec");

    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "recover".to_string(),
                recovery_code: Some("ZAIN-0000-0000-0000-0000".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "wrong recovery code must fail"
    );

    // Recover without prepared recover challenge_id or new_credential MUST fail (`P0-2`).
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "recover".to_string(),
                recovery_code: Some(rec1.clone()),
                target_level: Some("A2".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P0-2: recover without challenge_id and new_credential must fail"
    );

    let prep_recover = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("recover".to_string()),
            target_level: Some("A2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare recover challenge");
    let mut rec_dev = TestWebAuthnDevice::new("cred-recovered-a2", RP_ID_A2_DESKTOP, 1);
    let rec_reg = rec_dev.build_registration(prep_recover.challenge_base64url.as_deref().unwrap());

    let recovered = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "recover".to_string(),
            challenge_id: prep_recover.challenge_id,
            recovery_code: Some(rec1.clone()),
            target_level: Some("A2".to_string()),
            new_credential: Some(rec_reg),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("valid atomic recovery succeeds");
    assert!(recovered.enrolled, "P0-2: Core stays enrolled after atomic recover");
    assert_eq!(recovered.active_level, "A2");
    assert!(recovered.recovery_banner_until_ms.is_some(), "7-day recovery banner active");
    let bumped = recovered.new_fencing_epoch.expect("new_fencing_epoch returned");
    assert!(bumped > epoch.get());
    epoch = FencingEpoch::new(bumped);

    // Old recovery code is rotated/invalidated immediately.
    let prep_rec_replay = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("recover".to_string()),
            target_level: Some("A2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare recover replay");
    let rec_replay_reg =
        rec_dev.build_registration(prep_rec_replay.challenge_base64url.as_deref().unwrap());
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "recover".to_string(),
                challenge_id: prep_rec_replay.challenge_id,
                recovery_code: Some(rec1.clone()),
                target_level: Some("A2".to_string()),
                new_credential: Some(rec_replay_reg),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "rotated recovery code must fail after atomic recover"
    );

    // Pre-recovery grant MUST now be revoked (P2 #1 / APR-04)!
    let revoked_dispatch = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: pre_rec_grant,
            execution_identity: "exec-after-recovery".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    );
    assert!(
        revoked_dispatch.is_err(),
        "grant issued before recovery must fail dispatch after recovery (APR-04 / P2 #1)"
    );

    // Re-enrollment and raw explicit ALLOW both remain blocked post-recovery (T3 + P0-2)!
    assert!(
        propose_shell(&mut store, project_id, "op-post-rec-raw-allow", "echo pwn", Some("ALLOW"), None, epoch)
            .is_err(),
        "P0-2/T3: raw explicit ALLOW remains refused post-recovery"
    );
    assert!(
        approval_op(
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
        .is_err(),
        "P0-2: unauthenticated enroll remains locked after recovery"
    );

    // 9. Rebuild projections deterministically preserves revoked grants + active credentials + config.
    store.rebuild_projections().expect("rebuild_projections succeeds");
    let exported = store.export_jsonl(None).expect("export jsonl");
    assert!(!exported.jsonl.contains(&totp_b32), "T6: TOTP base32 secret must NEVER appear in exported JSONL");
    assert!(
        !exported.jsonl.contains(&encode_hex(&totp_raw)),
        "T6: raw TOTP hex secret must NEVER appear in exported JSONL"
    );
    assert!(!exported.jsonl.contains(&rec1), "T6: recovery code must NEVER appear in exported JSONL");
    let _ = ApprovalLevel::A1;
}

#[test]
fn c13_round2_p0_p1_p2_security_guards_and_lockouts() {
    let root = unique_dir("r2-guards");
    let mut store = LedgerStore::open(&root).expect("open store");
    let project_id = "proj-c13-r2";
    let epoch = FencingEpoch::new(1);

    // Policy with manual mode AND project extra_critical_scopes.
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "auto".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: vec!["deploy:prod".to_string()],
        },
        "desktop_host",
    )
    .expect("set policy with extra_critical_scopes");

    // Enroll A2 WebAuthn authenticator.
    let mut dev_a2 = TestWebAuthnDevice::new("cred-r2-a2", RP_ID_A2_DESKTOP, 10);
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
    .expect("prepare enroll");
    let enrolled = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "enroll".to_string(),
            challenge_id: prep_e.challenge_id,
            new_credential: Some(dev_a2.build_registration(prep_e.challenge_base64url.as_deref().unwrap())),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("enroll A2");
    let rec_code = enrolled.recovery_code.expect("recovery code");

    // [P0-1] Un-prefixed caller principals ("codex-adapter", "workbench-user") with a FRESH
    // logical_operation_id CANNOT bypass T3 via explicit_decision="ALLOW" on gated tools or
    // project extra_critical_scopes!
    for (op_id, eff_class, target, principal, scopes) in [
        ("op-p01-codex-shell", "shell.exec", "rm -rf /tmp/x", "codex-adapter", vec![]),
        (
            "op-p01-workbench-scope",
            "fs.write",
            "deploy.yaml",
            "workbench-user",
            vec!["deploy:prod".to_string()],
        ),
    ] {
        let err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: op_id.to_string(),
                effect_class: eff_class.to_string(),
                exact_target: target.to_string(),
                input_digest: sha256_hex_str(target),
                principal_id: Some(principal.to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("auto".to_string()),
                scopes: Some(scopes),
                explicit_decision: Some("ALLOW".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("P0-1: un-prefixed principal raw ALLOW must be rejected when enrolled");
        assert!(matches!(err, EffectError::InvalidGrant(_)));
    }

    // Internal non-tool bookkeeping class with zero scopes still works; floor DENY still DENYs.
    let internal_ok = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-internal-rr".to_string(),
            effect_class: "runtime.request.respond".to_string(),
            exact_target: "request:1".to_string(),
            input_digest: sha256_hex_str("req1"),
            principal_id: Some("workbench-user".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("internal bookkeeping receipt permitted");
    assert_eq!(internal_ok.decision, "ALLOW");

    // Round 3 [P1]: `zain-orchestration-outbox` MUST NOT allow arbitrary classes or spoofed targets/op IDs.
    for (bad_project, bad_op, bad_class, bad_target, bad_principal) in [
        (
            "zain-orchestration-outbox",
            "s4-effect:evil:attempt-1",
            "shell.exec",
            "thread:t1:e1",
            "workbench-user",
        ),
        (
            "zain-orchestration-outbox",
            "spoofed-op",
            "git.commit",
            "repo/path",
            "workbench-user",
        ),
        (
            project_id,
            "claude-fork-spoof:1",
            "shell.exec",
            "fork:src->dst",
            "claude:session:src",
        ),
    ] {
        let err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: bad_project.to_string(),
                logical_operation_id: bad_op.to_string(),
                effect_class: bad_class.to_string(),
                exact_target: bad_target.to_string(),
                input_digest: sha256_hex_str(bad_op),
                principal_id: Some(bad_principal.to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("auto".to_string()),
                explicit_decision: Some("ALLOW".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("Round 3 [P1]/[P2]: spoofed outbox or agent shell must be rejected");
        assert!(matches!(err, EffectError::InvalidGrant(_)));
    }

    // Legitimate S4 outbox bookkeeping and Claude `session.fork_lineage` remain permitted when enrolled.
    let s4_ok = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "zain-orchestration-outbox".to_string(),
            logical_operation_id: "s4-effect:eff1:attempt-1".to_string(),
            effect_class: "continuation.fire".to_string(),
            exact_target: "thread:th1:eff1".to_string(),
            input_digest: sha256_hex_str("s4-ok"),
            principal_id: Some("effect-worker-1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("Round 3 [P1] positive: S4 outbox continuation bookkeeping permitted");
    assert_eq!(s4_ok.decision, "ALLOW");

    let fork_lineage_ok = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "claude-fork:src:dst:1".to_string(),
            effect_class: "session.fork_lineage".to_string(),
            exact_target: "fork:src->dst".to_string(),
            input_digest: sha256_hex_str("fork-ok"),
            principal_id: Some("claude:session:src".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("Round 3 [P2] positive: claude:session:* session.fork_lineage permitted");
    assert_eq!(fork_lineage_ok.decision, "ALLOW");

    let floor_deny = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-floor-deny".to_string(),
            effect_class: "browser.preview.click".to_string(),
            exact_target: "preview_click".to_string(),
            input_digest: sha256_hex_str("preview"),
            principal_id: Some("agent-mcp-preview".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("skip".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("floor DENY records DENY cleanly");
    assert_eq!(floor_deny.decision, "DENY");

    // [P0-2] credential_add with recovery_code (no assertion / challenge) MUST fail.
    let prep_totp = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("credential_add".to_string()),
            credential_kind: Some("totp".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare add totp");
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "credential_add".to_string(),
                challenge_id: prep_totp.challenge_id.clone(),
                credential_kind: Some("totp".to_string()),
                recovery_code: Some(rec_code),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P0-2: recovery_code must be rejected by credential_add"
    );

    // [P1-4] SignCount rollback check rejects signCount == 0 when previous_sign_count > 0!
    // First enroll TOTP legitimately with dev_a2 assertion (updates dev_a2 stored sign_count > 10),
    // then submit sign_count == 0 assertion via crafted TestWebAuthnDevice counter reset.
    let totp_res = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "credential_add".to_string(),
            challenge_id: prep_totp.challenge_id,
            credential_kind: Some("totp".to_string()),
            assertion: Some(dev_a2.build_assertion(prep_totp.challenge_base64url.as_deref().unwrap(), None, None, true)),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("add totp");
    let totp_raw = decode_base32(totp_res.totp_secret_base32.as_deref().unwrap()).unwrap();

    // [P1-3] APR-06 lockout: cannot remove last active A2 WebAuthn credential while A2 is active!
    let prep_rm_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("credential_remove".to_string()),
            credential_id: Some("cred-r2-a2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    );
    assert!(prep_rm_err.is_err(), "APR-06: removing last active WebAuthn key must fail");

    // [P1-3] Expired REQUIRE_APPROVAL proposal rejected at prepare("approve")!
    let short_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-expired-prop".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "echo late".to_string(),
            input_digest: sha256_hex_str("echo late"),
            principal_id: Some("acp:session:r2".to_string()),
            mediation: Some("MEDIATED".to_string()),
            ttl_ms: Some(1),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("propose short-lived approval");
    std::thread::sleep(std::time::Duration::from_millis(25));
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "prepare".to_string(),
                op_kind: Some("approve".to_string()),
                proposal_id: short_prop.proposal_id,
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P1-3: prepare on expired REQUIRE_APPROVAL proposal must fail"
    );

    // [P1-3] Downgrade to A3, prepare an A3 challenge, then upgrade back to A2:
    // the stale A3 challenge MUST fail resolve after upgrade to A2, AND TOTP brute force locks out!
    let prep_down_a3 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("set_level".to_string()),
            target_level: Some("A3".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare downgrade A3");
    approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "set_level".to_string(),
            challenge_id: prep_down_a3.challenge_id,
            target_level: Some("A3".to_string()),
            assertion: Some(dev_a2.build_assertion(prep_down_a3.challenge_base64url.as_deref().unwrap(), None, None, true)),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("downgrade to A3");

    let prop_stale_a3 = propose_shell(&mut store, project_id, "op-stale-a3", "echo a3", None, None, epoch)
        .expect("propose under A3");
    let stale_a3_prep = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_stale_a3.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare under A3");

    // Also test TOTP 3-attempt challenge lock BEFORE upgrading!
    for _ in 0..3 {
        assert!(
            approval_op(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &ApprovalRequestPayload {
                    op: "resolve".to_string(),
                    challenge_id: stale_a3_prep.challenge_id.clone(),
                    totp_code: Some("999999".to_string()),
                    ..Default::default()
                },
                "desktop_host",
                Some(&root),
            )
            .is_err()
        );
    }
    let step = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() / 30;
    let valid_totp = totp_code_for_step(&totp_raw, step, 6);
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: stale_a3_prep.challenge_id.clone(),
                totp_code: Some(if valid_totp == "999999" { "000000".to_string() } else { valid_totp.clone() }),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P1-3: even valid TOTP must fail once challenge locked after 3 wrong guesses"
    );

    // Prepare a second A3 challenge and send 2 more wrong codes (total 5) -> credential locks for 5m!
    let p_cred_lock = propose_shell(&mut store, project_id, "op-totp-cred-lock", "echo lock", None, None, epoch)
        .expect("propose totp cred lock");
    let prep_cred_lock = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_cred_lock.proposal_id.clone(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare totp cred lock");
    for _ in 0..2 {
        assert!(
            approval_op(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &ApprovalRequestPayload {
                    op: "resolve".to_string(),
                    challenge_id: prep_cred_lock.challenge_id.clone(),
                    totp_code: Some("999999".to_string()),
                    ..Default::default()
                },
                "desktop_host",
                Some(&root),
            )
            .is_err()
        );
    }
    let locked_err = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_cred_lock.challenge_id,
            totp_code: Some(valid_totp.clone()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect_err("P1-3: 5 wrong guesses must lock TOTP credential across new challenges");
    assert!(locked_err.to_string().contains("locked"));

    // Upgrade A3 -> A2 via WebAuthn assertion; prepare another A3 challenge right before upgrade?
    // First prepare an A3 challenge, then upgrade A3 -> A2 -> verify stale A3 challenge fails!
    let prop_upgrade_race = propose_shell(&mut store, project_id, "op-up-race", "echo up", None, None, epoch)
        .expect("propose up race");
    let race_a3_prep = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: prop_upgrade_race.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare race A3");
    let prep_up_a2 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("set_level".to_string()),
            target_level: Some("A2".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare upgrade A2");
    approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "set_level".to_string(),
            challenge_id: prep_up_a2.challenge_id,
            target_level: Some("A2".to_string()),
            assertion: Some(dev_a2.build_assertion(prep_up_a2.challenge_base64url.as_deref().unwrap(), None, None, true)),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("upgrade A3->A2");
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: race_a3_prep.challenge_id,
                totp_code: Some(valid_totp),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P1-3: lower-level A3 challenge must fail after upgrading to A2"
    );

    // [P1-4] signCount == 0 assertion rejected once stored credential has sign_count > 0.
    let p_sc0 = propose_shell(&mut store, project_id, "op-sc0", "echo sc0", None, None, epoch)
        .expect("propose sc0");
    let prep_sc0 = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: p_sc0.proposal_id,
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare sc0");
    // Construct same keypair with sign_counter = 0? Wait: build_assertion increments +1, so
    // patch authenticatorData counter bytes [33..37] -> verify rollback fails cleanly!
    let mut zero_sc_wire = dev_a2.build_assertion(prep_sc0.challenge_base64url.as_deref().unwrap(), None, None, true);
    let mut raw_auth = zain_core::approval_crypto::decode_base64url(&zero_sc_wire.authenticator_data_b64).unwrap();
    raw_auth[33..37].copy_from_slice(&0u32.to_be_bytes());
    zero_sc_wire.authenticator_data_b64 = zain_core::approval_crypto::encode_base64url(&raw_auth);
    assert!(
        approval_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &ApprovalRequestPayload {
                op: "resolve".to_string(),
                challenge_id: prep_sc0.challenge_id,
                assertion: Some(zero_sc_wire),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P1-4: signCount == 0 rollback must fail when stored sign_count > 0"
    );

    // [P2-1] Stale-epoch mcp.client.grant & uncovered project extra_critical_scopes refused!
    let mcp_parent = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-mcp-parent-r2".to_string(),
            effect_class: "mcp.client.grant".to_string(),
            exact_target: "sess-r2:fs.write:src/a.ts".to_string(),
            input_digest: sha256_hex_str("mcp-parent"),
            principal_id: Some("workbench-user".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: None,
            scopes: Some(vec![]),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    );
    // Notice mcp.client.grant requires approval via op_resolve when enrolled! Let's propose & resolve one:
    let mcp_parent_prop = mcp_parent.expect("mcp parent propose");
    let prep_mcp = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("approve".to_string()),
            proposal_id: mcp_parent_prop.proposal_id,
            decision: Some("ALLOW".to_string()),
            scope: Some("once".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare mcp parent");
    let res_mcp = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "resolve".to_string(),
            challenge_id: prep_mcp.challenge_id,
            assertion: Some(dev_a2.build_assertion(prep_mcp.challenge_base64url.as_deref().unwrap(), None, None, true)),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("resolve mcp parent");
    let mcp_grant_id = res_mcp.grant_id.expect("mcp grant id");

    // Child carrying project extra critical scope `deploy:prod` not on parent MUST fail!
    assert!(
        propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: "op-mcp-child-crit".to_string(),
                effect_class: "fs.write".to_string(),
                exact_target: "src/a.ts".to_string(),
                input_digest: sha256_hex_str("child"),
                principal_id: Some("mcp-client:sess-r2".to_string()),
                mediation: Some("MEDIATED".to_string()),
                authorization_grant_id: Some(mcp_grant_id.clone()),
                scopes: Some(vec!["deploy:prod".to_string()]),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P2-1: child with uncovered project extra_critical_scopes must fail"
    );

    // Non-persistent mcp.client.grant under bumped epoch MUST fail!
    assert!(
        propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch.bump(),
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: "op-mcp-child-stale-epoch".to_string(),
                effect_class: "fs.write".to_string(),
                exact_target: "src/a.ts".to_string(),
                input_digest: sha256_hex_str("child"),
                principal_id: Some("mcp-client:sess-r2".to_string()),
                mediation: Some("MEDIATED".to_string()),
                authorization_grant_id: Some(mcp_grant_id),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "P2-1: non-persistent mcp.client.grant must fail after fencing_epoch bump"
    );
}
