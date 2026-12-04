#![forbid(unsafe_code)]

//! Wave 2C-6 (`K-04`, `K-08`) + Wave 2C-5 `[P3]` #3/#4 Rust Core qualification & mutation controls:
//! - `ZCR-T17`: `floor:reviewer_readonly` blocks write/exec/spawn/git-commit for reviewer principals even in `skip` mode + mutation control.
//! - `R14 §5.2` / `ZCR-T33`: `review.run` auto-allows `local_review_route` (`SAFE`) and requires approval for `cloud_review_egress` or `review_secret_screen_hit`.
//! - `[P3]` #3: `is_subagent_principal` handles whitespace + mixed case.
//! - `[P3]` #4: `canonicalize_model_slug` preserves bare trailing `@` (`gpt-5.4@` -> `gpt-5-4@`) to match TypeScript.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};
use zain_contracts::{
    EffectDispatchRequestPayload, EffectProposeRequestPayload, EffectReportRequestPayload,
    FencingEpoch, PolicySetRequestPayload, ProtocolVersion, RolePinSetRequestPayload,
    RolePinVerifyIndependenceRequestPayload,
};
use zain_core::approval_crypto::encode_hex;
use zain_core::{
    EffectError, LedgerStore, canonicalize_model_slug, dispatch_effect, propose_effect,
    propose_effect_with_reviewer_floor_control, report_effect, set_project_policy, set_role_pin,
    verify_role_independence,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-k04k08-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn sha256_hex_str(raw: &str) -> String {
    let digest: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
    encode_hex(&digest)
}

#[test]
fn zcr_t17_reviewer_readonly_floor_denies_writes_in_skip_mode_with_mutation_control() {
    let root = unique_dir("t17");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-zcr-t17";

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "skip".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set skip policy");

    for (idx, (principal, effect_class)) in [
        ("review:delegated:run-1", "fs.write"),
        ("reviewer:run-2", "terminal.exec"),
        ("claude:reviewer:r3", "process.spawn"),
        ("review:delegated:run-1", "git.commit"),
    ]
    .into_iter()
    .enumerate()
    {
        let op_id = format!("t17-deny-{idx}");
        let res = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: op_id.clone(),
                effect_class: effect_class.to_string(),
                exact_target: "src/app.ts".to_string(),
                input_digest: sha256_hex_str(&op_id),
                principal_id: Some(principal.to_string()),
                permission_mode: Some("skip".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("propose should succeed with durable DENY decision");
        assert_eq!(res.decision, "DENY", "{effect_class} must be denied for {principal}");
        assert!(res.grant_id.is_empty());
        assert!(
            res.policy_reason
                .as_deref()
                .is_some_and(|r| r.contains("reviewer_readonly_floor")),
            "expected reviewer_readonly_floor reason, got {:?}",
            res.policy_reason
        );
        let stored = store
            .get_grant_by_operation(&op_id)
            .expect("query grant")
            .expect("DENY receipt persisted");
        assert_eq!(stored.decision, "DENY");
    }

    // Reviewer principals cannot obtain standing grants or session/persistent scopes.
    for bad_class in ["provider.grant.fs.write", "mcp.client.grant"] {
        let err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("t17-standing-{bad_class}"),
                effect_class: bad_class.to_string(),
                exact_target: "src/app.ts".to_string(),
                input_digest: sha256_hex_str(bad_class),
                principal_id: Some("review:delegated:run-1".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("reviewer standing grant must be refused");
        assert!(matches!(err, EffectError::InvalidGrant(_)));
    }

    // Read-broker / safe read effects and review dispositions remain allowed (`SAFE`).
    for ok_class in ["fs.read", "mcp.review.read_broker.read_file", "review.disposition"] {
        let op_id = format!("t17-allow-{ok_class}");
        let res = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: op_id.clone(),
                effect_class: ok_class.to_string(),
                exact_target: "src/app.ts".to_string(),
                input_digest: sha256_hex_str(&op_id),
                principal_id: Some("review:delegated:run-1".to_string()),
                permission_mode: Some("skip".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("read-only reviewer effect allowed");
        assert_eq!(res.decision, "ALLOW");
    }

    // Mutation control: disabling the reviewer readonly floor flips fs.write DENY -> ALLOW in skip mode.
    let mutant = propose_effect_with_reviewer_floor_control(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "t17-mutant-write".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "src/app.ts".to_string(),
            input_digest: sha256_hex_str("mutant"),
            principal_id: Some("review:delegated:run-1".to_string()),
            permission_mode: Some("skip".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
        true,
    )
    .expect("mutant proposal succeeds");
    assert_eq!(
        mutant.decision, "ALLOW",
        "ZCR-T17 mutation control: removing reviewer_readonly_floor must expose write in skip mode"
    );

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn k04_k08_review_run_policy_and_wave2c5_p3_fixes() {
    let root = unique_dir("review-run");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-k08";

    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "manual".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set manual policy");

    // 1. Local review run auto-allows (`SAFE`) even under manual mode, dispatches, and reports digest.
    let local_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "review-local-1".to_string(),
            effect_class: "review.run".to_string(),
            exact_target: "repo@base..head".to_string(),
            input_digest: sha256_hex_str("manifest-local"),
            principal_id: Some("desktop_host".to_string()),
            scopes: Some(vec!["local_review_route".to_string()]),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("local review.run allowed");
    assert_eq!(local_prop.decision, "ALLOW");
    assert_eq!(local_prop.replay_class, "SAFE");

    let disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: local_prop.grant_id,
            execution_identity: "delegated-run-1".to_string(),
            project_id: project_id.to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("dispatch local review.run");

    let rep = report_effect(
        &mut store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: disp.dispatch_id,
            outcome: "APPLIED".to_string(),
            project_id: project_id.to_string(),
            postcondition_digest: Some(sha256_hex_str("findings-digest-1")),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("report local review.run");
    assert_eq!(rep.outcome, "APPLIED");

    // 2. Cloud egress and secret-screen hits require explicit approval even in skip mode.
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "skip".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "desktop_host",
    )
    .expect("set skip policy");

    for scope in ["cloud_review_egress", "review_secret_screen_hit"] {
        let req = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("review-gate-{scope}"),
                effect_class: "review.run".to_string(),
                exact_target: "repo@base..head".to_string(),
                input_digest: sha256_hex_str(scope),
                principal_id: Some("desktop_host".to_string()),
                permission_mode: Some("skip".to_string()),
                scopes: Some(vec!["local_review_route".to_string(), scope.to_string()]),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect("cloud/secret-screen review.run evaluated");
        assert_eq!(
            req.decision, "REQUIRE_APPROVAL",
            "scope `{scope}` must require approval even in skip mode"
        );
    }

    // 3. Wave 2C-5 [P3] #3 & Wave 2C-6 [P3]-3: whitespace / mixed-case subagent and `:review:` principals cannot take session scopes or write.
    for sub_principal in [
        " Subagent:w1 ",
        "ACP:session:t1:SubAgent:w2",
        "ACP:session:t1:Review:d1",
        " mcp:session:review:d2 ",
    ] {
        let err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("p3-sub-{sub_principal}"),
                effect_class: "shell.exec".to_string(),
                exact_target: "echo hi".to_string(),
                input_digest: sha256_hex_str(sub_principal),
                principal_id: Some(sub_principal.to_string()),
                scopes: Some(vec!["grant_scope:session".to_string()]),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect_err("whitespace/mixed-case subagent or :review: principal must be rejected for session scope");
        assert!(matches!(err, EffectError::InvalidGrant(_)));
    }

    for rev_principal in ["ACP:session:t1:Review:d1", " mcp:session:review:d2 "] {
        let resp = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("p3-rev-floor-{rev_principal}"),
                effect_class: "fs.write".to_string(),
                exact_target: "src/app.ts".to_string(),
                input_digest: sha256_hex_str(rev_principal),
                principal_id: Some(rev_principal.to_string()),
                permission_mode: Some("skip".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .expect(":review: principal fs.write evaluated");
        assert_eq!(resp.decision, "DENY");
        assert!(
            resp.policy_reason
                .as_deref()
                .unwrap_or("")
                .starts_with("reviewer_readonly_floor"),
            "expected reviewer_readonly_floor for `{rev_principal}`, got {:?}",
            resp.policy_reason
        );
    }

    // 4. Wave 2C-5 [P3] #4: bare trailing '@' matches TypeScript canonicalizer (`gpt-5.4@` -> `gpt-5-4@`).
    assert_eq!(canonicalize_model_slug("gpt-5.4@"), "gpt-5-4@");
    assert_eq!(canonicalize_model_slug("gpt-5.4@latest"), "gpt-5-4");

    // 5. Wave 2C-6 [P0]-2 Core defense-in-depth: inline builder candidate cannot shadow stored builder pin.
    set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "builder".to_string(),
            route_id: "hosted:openai".to_string(),
            provider_family: "openai".to_string(),
            model_id: "gpt-5.4".to_string(),
            endpoint_url: None,
            account_ref: Some("acct-openai".to_string()),
        },
        "desktop_host",
    )
    .expect("pin builder for P0-2 check");
    let spoofed_verify = verify_role_independence(
        &store,
        epoch,
        &RolePinVerifyIndependenceRequestPayload {
            project_id: project_id.to_string(),
            builder_route_id: Some("fake:builder".to_string()),
            builder_provider_family: Some("anthropic".to_string()),
            builder_model_id: Some("claude-sonnet-4-6".to_string()),
            reviewer_route_id: Some("hosted:openai".to_string()),
            reviewer_provider_family: Some("openai".to_string()),
            reviewer_model_id: Some("gpt-5.4".to_string()),
            ..Default::default()
        },
    )
    .expect("verify_role_independence rejects conflicting inline builder candidate");
    assert!(!spoofed_verify.independent);
    assert_eq!(spoofed_verify.reason_code, "POL03_ROLE_PIN_MISMATCH");

    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}
