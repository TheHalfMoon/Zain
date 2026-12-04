#![forbid(unsafe_code)]

//! V-01 (`POL-03`, `ADR-008`) Core per-role model route pinning & reviewer-vs-builder
//! independence qualification + live `zain-core` IPC tests.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use zain_contracts::{
    Capability, FencingEpoch, Principal, ProtocolEnvelope, ProtocolErrorCode, ProtocolVersion,
    RequestEnvelope, RequestFields, ResponseEnvelope, RolePinListRequestPayload,
    RolePinSetRequestPayload, RolePinVerifyIndependenceRequestPayload, encode_frame, read_frame,
};
use zain_core::{
    EffectError, LedgerStore, RoleIndependenceMutationControls, canonicalize_model_slug,
    list_role_pins, set_role_pin, verify_role_independence,
    verify_role_independence_with_controls,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-v01-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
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
fn v01_role_pins_persistence_secret_guard_and_pol03_independence() {
    let root = unique_dir("core");
    let mut store = LedgerStore::open(&root).expect("open store");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-v01";

    // Canonicalizer sanity check across Bedrock / OpenRouter / dated slugs.
    assert_eq!(
        canonicalize_model_slug("us.anthropic.claude-sonnet-4-6-v1:0"),
        "claude-sonnet-4-6"
    );
    assert_eq!(
        canonicalize_model_slug("anthropic.claude-sonnet-4-6-v1:latest"),
        "claude-sonnet-4-6"
    );
    assert_eq!(
        canonicalize_model_slug("anthropic/claude-sonnet-4.6/"),
        "claude-sonnet-4-6"
    );
    assert_eq!(
        canonicalize_model_slug("claude-sonnet-4-6@20260301"),
        "claude-sonnet-4-6"
    );
    assert_eq!(
        canonicalize_model_slug("claude-sonnet-4-6-20260301"),
        "claude-sonnet-4-6"
    );
    assert_eq!(canonicalize_model_slug("openai/gpt-5.4"), "gpt-5-4");
    assert_eq!(canonicalize_model_slug("openai/gpt-5.4/"), "gpt-5-4");
    assert_eq!(canonicalize_model_slug("gpt-5.4-20260101"), "gpt-5-4");
    assert_eq!(
        canonicalize_model_slug("models/gemini-2.5-pro"),
        "gemini-2-5-pro"
    );

    // 1. Secret-boundary rejection before ledger mutation.
    let secret_route_err = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "builder".to_string(),
            route_id: "route-builder".to_string(),
            provider_family: "anthropic".to_string(),
            model_id: "claude-sonnet-4-6".to_string(),
            endpoint_url: Some("https://user:raw-secret@api.example.com/v1".to_string()),
            account_ref: Some("acct-1".to_string()),
        },
        "desktop_host",
    )
    .expect_err("raw URL userinfo secret must be refused");
    assert!(matches!(
        secret_route_err,
        EffectError::SecretBoundaryViolation(_)
    ));

    let raw_key_err = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "builder".to_string(),
            route_id: "route-builder".to_string(),
            provider_family: "anthropic".to_string(),
            model_id: "claude-sonnet-4-6".to_string(),
            endpoint_url: None,
            account_ref: Some("sk-ant-api03-leak0123456789abcdef".to_string()),
        },
        "desktop_host",
    )
    .expect_err("raw API token in account_ref must be refused");
    assert!(matches!(raw_key_err, EffectError::SecretBoundaryViolation(_)));

    for (label, bad_endpoint, bad_acct) in [
        ("embedded_sk", None, Some("org1:sk-or-v1-0123456789abcdef")),
        (
            "bare_jwt",
            None,
            Some("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig"),
        ),
        (
            "fragment_token",
            Some("https://api.example.com/v1#access_token=secret123"),
            Some("acct-frag"),
        ),
    ] {
        let extra_err = set_role_pin(
            &mut store,
            epoch,
            &RolePinSetRequestPayload {
                project_id: project_id.to_string(),
                role: "builder".to_string(),
                route_id: format!("route-{label}"),
                provider_family: "anthropic".to_string(),
                model_id: "claude-sonnet-4-6".to_string(),
                endpoint_url: bad_endpoint.map(ToString::to_string),
                account_ref: bad_acct.map(ToString::to_string),
            },
            "desktop_host",
        )
        .expect_err("P2-5 raw secret pattern must be refused");
        assert!(matches!(extra_err, EffectError::SecretBoundaryViolation(_)));
    }

    let empty_before = list_role_pins(
        &store,
        epoch,
        &RolePinListRequestPayload {
            project_id: project_id.to_string(),
        },
    )
    .expect("list empty pins");
    assert!(empty_before.pins.is_empty());

    // 2. Pin builder on Bedrock Sonnet 4.6.
    let set_builder = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "builder".to_string(),
            route_id: "route-bedrock-builder".to_string(),
            provider_family: "bedrock".to_string(),
            model_id: "us.anthropic.claude-sonnet-4-6-v1:0".to_string(),
            endpoint_url: Some("https://bedrock-runtime.us-east-1.amazonaws.com".to_string()),
            account_ref: Some("aws-account-builder".to_string()),
        },
        "desktop_host",
    )
    .expect("pin builder");
    assert_eq!(set_builder.pin.canonical_model, "claude-sonnet-4-6");
    assert_eq!(set_builder.pin.role, "builder");

    // Only builder pinned -> verify fails closed with POL03_MISSING_ROLE_PIN.
    let missing_rev = verify_role_independence(
        &store,
        epoch,
        &RolePinVerifyIndependenceRequestPayload {
            project_id: project_id.to_string(),
            ..Default::default()
        },
    )
    .expect("verify missing reviewer");
    assert!(!missing_rev.independent);
    assert_eq!(missing_rev.reason_code, "POL03_MISSING_ROLE_PIN");

    // 3. Attempting to pin reviewer with SAME route_id fails POL-03.
    let same_route_err = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "reviewer".to_string(),
            route_id: "route-bedrock-builder".to_string(),
            provider_family: "openai".to_string(),
            model_id: "openai/gpt-5.4-20260101".to_string(),
            endpoint_url: Some("https://api.openai.com/v1".to_string()),
            account_ref: Some("openai-acct-2".to_string()),
        },
        "desktop_host",
    )
    .expect_err("POL03_SAME_ROUTE_ID must be refused on set_role_pin");
    assert!(matches!(same_route_err, EffectError::PolicyDenied(_)));
    assert!(same_route_err.to_string().contains("POL03_SAME_ROUTE_ID"));

    // 4. Same underlying canonical model across DIFFERENT account/provider/route_id MUST fail POL-03!
    let same_model_req = RolePinVerifyIndependenceRequestPayload {
        project_id: project_id.to_string(),
        builder_route_id: None,
        builder_provider_family: None,
        builder_model_id: None,
        builder_endpoint_url: None,
        builder_account_ref: None,
        reviewer_route_id: Some("route-anthropic-direct-reviewer".to_string()),
        reviewer_provider_family: Some("anthropic".to_string()),
        reviewer_model_id: Some("claude-sonnet-4-6-20260301".to_string()),
        reviewer_endpoint_url: Some("https://api.anthropic.com/v1".to_string()),
        reviewer_account_ref: Some("anthropic-acct-reviewer".to_string()),
    };
    let same_model_verified =
        verify_role_independence(&store, epoch, &same_model_req).expect("verify same model");
    assert!(!same_model_verified.independent);
    assert_eq!(
        same_model_verified.reason_code,
        "POL03_SAME_MODEL_ACROSS_ACCOUNTS"
    );

    // Mutation control: disabling model identity check causes same-model cross-account to pass!
    let bypassed = verify_role_independence_with_controls(
        &store,
        epoch,
        &same_model_req,
        RoleIndependenceMutationControls {
            skip_model_identity_check: true,
        },
    )
    .expect("mutation control verify");
    assert!(
        bypassed.independent,
        "mutation control must prove strict model-identity guard fails when disabled"
    );

    let same_model_pin_err = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "reviewer".to_string(),
            route_id: "route-anthropic-direct-reviewer".to_string(),
            provider_family: "anthropic".to_string(),
            model_id: "claude-sonnet-4-6-20260301".to_string(),
            endpoint_url: Some("https://api.anthropic.com/v1".to_string()),
            account_ref: Some("anthropic-acct-reviewer".to_string()),
        },
        "desktop_host",
    )
    .expect_err("set_role_pin must reject same canonical model across different accounts");
    assert!(matches!(same_model_pin_err, EffectError::PolicyDenied(_)));

    // 5. Independent reviewer pin (GPT-5.4) succeeds & survives rebuild_projections().
    let set_reviewer = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "reviewer".to_string(),
            route_id: "route-openai-reviewer".to_string(),
            provider_family: "openai".to_string(),
            model_id: "openai/gpt-5.4-20260101".to_string(),
            endpoint_url: Some("https://api.openai.com/v1/".to_string()),
            account_ref: Some("openai-acct-reviewer".to_string()),
        },
        "desktop_host",
    )
    .expect("pin independent reviewer");
    assert_eq!(set_reviewer.pin.canonical_model, "gpt-5-4");
    assert_eq!(
        set_reviewer.pin.endpoint_url.as_deref(),
        Some("https://api.openai.com/v1")
    );

    let verified_indep = verify_role_independence(
        &store,
        epoch,
        &RolePinVerifyIndependenceRequestPayload {
            project_id: project_id.to_string(),
            ..Default::default()
        },
    )
    .expect("verify independent pair");
    assert!(verified_indep.independent);
    assert_eq!(verified_indep.reason_code, "POL03_INDEPENDENT");

    // Reverse bypass check: attempting to overwrite builder to gpt-5.4 matching reviewer must also be denied!
    let reverse_conflict_err = set_role_pin(
        &mut store,
        epoch,
        &RolePinSetRequestPayload {
            project_id: project_id.to_string(),
            role: "builder".to_string(),
            route_id: "route-openai-builder-alias".to_string(),
            provider_family: "openai".to_string(),
            model_id: "gpt-5.4".to_string(),
            endpoint_url: None,
            account_ref: Some("openai-acct-2".to_string()),
        },
        "desktop_host",
    )
    .expect_err("re-pinning builder to match stored reviewer model must be denied");
    assert!(matches!(reverse_conflict_err, EffectError::PolicyDenied(_)));

    // Projection rebuild + reopen chain verification.
    store.rebuild_projections().expect("rebuild projections");
    store.verify_chain().expect("verify ledger chain");
    drop(store);

    let reopened = LedgerStore::open(&root).expect("reopen ledger");
    let listed = list_role_pins(
        &reopened,
        epoch,
        &RolePinListRequestPayload {
            project_id: project_id.to_string(),
        },
    )
    .expect("list after reopen");
    assert_eq!(listed.pins.len(), 2);
    assert_eq!(listed.pins[0].role, "builder");
    assert_eq!(listed.pins[1].role, "reviewer");
    drop(reopened);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn v01_wire_v2_serves_role_pins_and_v1_rejects() {
    let root = unique_dir("wire");

    // V1 must reject V2-only RolePinList (fails closed).
    {
        let v1_root = unique_dir("wire-v1");
        let mut v1_child = spawn_core(&v1_root);
        send_frame(
            &mut v1_child,
            &ProtocolEnvelope::Request(RequestEnvelope::RolePinList(RequestFields {
                protocol_version: ProtocolVersion::V1,
                principal: Principal::DesktopHost,
                launch_id: 1,
                fencing_epoch: None,
                request_id: 1,
                payload: RolePinListRequestPayload {
                    project_id: "proj-v1".to_string(),
                },
            })),
        );
        drop(v1_child.stdin.take());
        let status = v1_child.wait().expect("wait v1 child");
        assert!(!status.success(), "V1 role.pin.list must fail closed");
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

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::Capabilities(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 2,
            payload: Default::default(),
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(f)) => {
            assert!(
                f.payload
                    .capabilities
                    .as_slice()
                    .contains(&Capability::RolePinManage)
            );
        }
        other => panic!("expected capabilities response, got {other:?}"),
    }

    // Set builder via wire.
    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::RolePinSet(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 3,
            payload: RolePinSetRequestPayload {
                project_id: "proj-wire-v01".to_string(),
                role: "builder".to_string(),
                route_id: "wire-builder".to_string(),
                provider_family: "anthropic".to_string(),
                model_id: "claude-sonnet-4-6-20260301".to_string(),
                endpoint_url: None,
                account_ref: Some("acct-b".to_string()),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::RolePinSet(f)) => {
            assert_eq!(f.payload.pin.canonical_model, "claude-sonnet-4-6");
        }
        other => panic!("expected role.pin.set response, got {other:?}"),
    }

    // Set conflicting reviewer (same model across accounts) -> ProtocolError PolicyDenied.
    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::RolePinSet(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 4,
            payload: RolePinSetRequestPayload {
                project_id: "proj-wire-v01".to_string(),
                role: "reviewer".to_string(),
                route_id: "wire-reviewer-same-model".to_string(),
                provider_family: "bedrock".to_string(),
                model_id: "us.anthropic.claude-sonnet-4-6-v1:0".to_string(),
                endpoint_url: None,
                account_ref: Some("acct-r".to_string()),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::ProtocolError(err) => {
            assert_eq!(err.payload.code, ProtocolErrorCode::PolicyDenied);
        }
        other => panic!("expected ProtocolError::PolicyDenied, got {other:?}"),
    }

    // Set independent reviewer -> ok, list & verify.
    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::RolePinSet(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 5,
            payload: RolePinSetRequestPayload {
                project_id: "proj-wire-v01".to_string(),
                role: "reviewer".to_string(),
                route_id: "wire-reviewer-gpt".to_string(),
                provider_family: "openai".to_string(),
                model_id: "gpt-5.4".to_string(),
                endpoint_url: None,
                account_ref: Some("acct-r".to_string()),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::RolePinSet(f)) => {
            assert_eq!(f.payload.pin.canonical_model, "gpt-5-4");
        }
        other => panic!("expected independent reviewer pin response, got {other:?}"),
    }

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::RolePinVerifyIndependence(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 6,
            payload: RolePinVerifyIndependenceRequestPayload {
                project_id: "proj-wire-v01".to_string(),
                ..Default::default()
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::RolePinVerifyIndependence(f)) => {
            assert!(f.payload.independent);
            assert_eq!(f.payload.reason_code, "POL03_INDEPENDENT");
        }
        other => panic!("expected role.pin.verify_independence response, got {other:?}"),
    }

    send_frame(
        &mut child,
        &ProtocolEnvelope::Request(RequestEnvelope::RolePinList(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 7,
            payload: RolePinListRequestPayload {
                project_id: "proj-wire-v01".to_string(),
            },
        })),
    );
    match recv_frame(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::RolePinList(f)) => {
            assert_eq!(f.payload.pins.len(), 2);
        }
        other => panic!("expected role.pin.list response, got {other:?}"),
    }

    drop(child.stdin.take());
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&root);
}
