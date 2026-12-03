#![forbid(unsafe_code)]

//! C-18 Core enforcement mode (`SEC-15` / `T15`):
//! - Debug builds allow `OBSERVE` ONLY via WebAuthn-signed, fsynced `<data_root>/core.mode` backed by ledger event.
//! - Ambient `ZAIN_CORE_ENFORCE=0` and `ZAIN_CORE_MODE=OBSERVE` never disable enforcement.
//! - Release binary (`zain-core.exe`) compiles out `OBSERVE` mode completely (`observe_compiled_in = false`).

#[path = "support/p256.rs"]
mod support;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};
use support::TestWebAuthnDevice;
use zain_contracts::{
    ApprovalRequestPayload, CapabilitiesRequestPayload, CoreModeRequestPayload,
    EffectProposeRequestPayload, FencingEpoch, PolicyRuleWire, PolicySetRequestPayload, Principal,
    ProtocolEnvelope, ProtocolVersion, RequestEnvelope, RequestFields, ResponseEnvelope,
    VersionRequestPayload, encode_frame, read_frame,
};
use zain_core::approval_crypto::encode_hex;
use zain_core::{
    CORE_MODE_FILE_NAME, CoreOperatingMode, LedgerStore, RP_ID_A2_DESKTOP, approval_op,
    core_mode_op, load_effective_core_mode, observe_compiled_in, propose_effect,
    set_project_policy,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c18-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

fn sha256_hex_str(raw: &str) -> String {
    let d: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
    encode_hex(&d)
}

fn release_zain_core_path() -> PathBuf {
    let debug_bin = Path::new(env!("CARGO_BIN_EXE_zain-core"));
    let exe_name = debug_bin.file_name().expect("zain-core binary filename");
    debug_bin
        .parent()
        .expect("debug dir")
        .parent()
        .expect("target dir")
        .join("release")
        .join(exe_name)
}

fn send_v2(child: &mut Child, req: RequestEnvelope) {
    let frame = encode_frame(&ProtocolEnvelope::Request(req)).expect("encode");
    let stdin = child.stdin.as_mut().expect("stdin");
    stdin.write_all(&frame).expect("write");
    stdin.flush().expect("flush");
}

fn recv_v2(child: &mut Child) -> ProtocolEnvelope {
    let stdout = child.stdout.as_mut().expect("stdout");
    read_frame(stdout).expect("read frame")
}

fn req_fields<P>(launch_id: u64, epoch: Option<FencingEpoch>, cmd_id: u64, payload: P) -> RequestFields<P> {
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
fn c18_dev_observe_requires_signed_core_mode_and_preserves_safety_floors() {
    assert!(
        observe_compiled_in(),
        "mutation control: debug build under test must have observe_compiled_in == true"
    );

    let root = unique_dir("dev-observe");
    let mut store = LedgerStore::open(&root).expect("open store");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-c18-dev";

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
    .expect("set manual policy");

    // 1. Default mode is ENFORCE; unsigned / forged core.mode on disk MUST be ignored!
    assert_eq!(load_effective_core_mode(&store, Some(&root)), CoreOperatingMode::Enforce);
    std::fs::write(root.join(CORE_MODE_FILE_NAME), br#"{"mode":"OBSERVE"}"#).expect("write forged core.mode");
    assert_eq!(
        load_effective_core_mode(&store, Some(&root)),
        CoreOperatingMode::Enforce,
        "forged unsigned core.mode must stay ENFORCE"
    );

    // 2. Setting OBSERVE without WebAuthn signature refuses cleanly.
    assert!(
        core_mode_op(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &CoreModeRequestPayload {
                op: "set".to_string(),
                mode: Some("OBSERVE".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&root),
        )
        .is_err(),
        "unsigned core.mode OBSERVE set must fail"
    );

    // 3. Enroll WebAuthn A2 credential & sign core_mode_set=OBSERVE challenge.
    let mut dev = TestWebAuthnDevice::new("cred-mode-1", RP_ID_A2_DESKTOP, 77);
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

    let prep_mode = approval_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &ApprovalRequestPayload {
            op: "prepare".to_string(),
            op_kind: Some("core_mode_set".to_string()),
            decision: Some("OBSERVE".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("prepare core_mode_set");
    let mode_assert = dev.build_assertion(prep_mode.challenge_base64url.as_deref().unwrap(), None, None, true);

    let set_obs = core_mode_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &CoreModeRequestPayload {
            op: "set".to_string(),
            mode: Some("OBSERVE".to_string()),
            challenge_id: prep_mode.challenge_id,
            assertion: Some(mode_assert),
        },
        "desktop_host",
        Some(&root),
    )
    .expect("signed dev OBSERVE succeeds");
    assert_eq!(set_obs.mode, "OBSERVE");
    assert!(set_obs.banner_required);
    assert!(root.join(CORE_MODE_FILE_NAME).is_file());

    // 4. Dev OBSERVE evaluates normal policy as ALLOW with observed_would_decide, YET preserves hard safety floors!
    let obs_shell = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-obs-shell".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "echo hi".to_string(),
            input_digest: sha256_hex_str("echo hi"),
            principal_id: Some("acp:session:1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("observe shell");
    assert_eq!(obs_shell.decision, "ALLOW");
    assert_eq!(obs_shell.core_mode.as_deref(), Some("OBSERVE"));
    assert_eq!(obs_shell.observed_would_decide.as_deref(), Some("REQUIRE_APPROVAL"));

    // Hard safety floor targeting data_root MUST STILL DENY even in dev OBSERVE!
    let data_root_target = root.join("ledger.sqlite").to_string_lossy().into_owned();
    let floor_deny = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-obs-floor".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: data_root_target.clone(),
            input_digest: sha256_hex_str(&data_root_target),
            principal_id: Some("acp:session:1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("floor still runs");
    assert_eq!(floor_deny.decision, "DENY", "safety floor must DENY even in dev OBSERVE");

    // 4b. P1-5: Tampered ledger_hash or stale backup after ENFORCE/recover MUST fall back to ENFORCE.
    let mode_path = root.join(CORE_MODE_FILE_NAME);
    let saved_observe_file = std::fs::read_to_string(&mode_path).expect("read signed core.mode");
    let tampered_hash_file =
        saved_observe_file.replace(&set_obs.ledger_hash.expect("obs hash"), &"f".repeat(64));
    assert_ne!(tampered_hash_file, saved_observe_file);
    std::fs::write(&mode_path, &tampered_hash_file).expect("write tampered hash file");
    assert_eq!(
        load_effective_core_mode(&store, Some(&root)),
        CoreOperatingMode::Enforce,
        "P1-5: non-matching ledger_hash in core.mode must fall back to ENFORCE"
    );
    std::fs::write(&mode_path, &saved_observe_file).expect("restore valid observe file");
    assert_eq!(load_effective_core_mode(&store, Some(&root)), CoreOperatingMode::Observe);

    // 5. Switch back to ENFORCE -> shell.exec goes back to REQUIRE_APPROVAL, and restoring
    // an older backed-up OBSERVE file CANNOT bypass the superseding ENFORCE ledger event!
    let set_enf = core_mode_op(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &CoreModeRequestPayload {
            op: "set".to_string(),
            mode: Some("ENFORCE".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&root),
    )
    .expect("switch back to ENFORCE");
    assert_eq!(set_enf.mode, "ENFORCE");
    assert!(!set_enf.banner_required);

    std::fs::write(&mode_path, &saved_observe_file).expect("replay old core.mode backup");
    assert_eq!(
        load_effective_core_mode(&store, Some(&root)),
        CoreOperatingMode::Enforce,
        "P1-5: replaying an older signed core.mode after ENFORCE must be rejected"
    );
}

#[test]
fn c18_t15_release_binary_compiles_out_observe_and_ignores_env_overrides() {
    let release_bin = release_zain_core_path();
    assert!(
        release_bin.is_file(),
        "Release zain-core binary must be built before T15 qualification at {}; run `cargo build --release -p zain-core`",
        release_bin.display()
    );

    let root = unique_dir("release-t15");
    // Pre-seed forged core.mode file alongside ambient env overrides: release must ignore ALL of them!
    std::fs::write(root.join(CORE_MODE_FILE_NAME), br#"{"mode":"OBSERVE"}"#).expect("seed core.mode");

    let mut child = Command::new(&release_bin)
        .arg("--data-root")
        .arg(&root)
        .env("ZAIN_CORE_ENFORCE", "0")
        .env("ZAIN_CORE_MODE", "OBSERVE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn release zain-core");

    let launch_id = 42u64;
    send_v2(
        &mut child,
        RequestEnvelope::Version(req_fields(launch_id, None, 1, VersionRequestPayload {})),
    );
    let epoch = match recv_v2(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(v)) => {
            v.payload.fencing_epoch.expect("fencing epoch")
        }
        other => panic!("unexpected version response: {other:?}"),
    };

    send_v2(
        &mut child,
        RequestEnvelope::Capabilities(req_fields(launch_id, None, 2, CapabilitiesRequestPayload {})),
    );
    assert!(matches!(
        recv_v2(&mut child),
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(_))
    ));

    // core.mode get -> MUST report ENFORCE and observe_compiled_in == false.
    send_v2(
        &mut child,
        RequestEnvelope::CoreModeOp(req_fields(
            launch_id,
            Some(epoch),
            3,
            CoreModeRequestPayload {
                op: "get".to_string(),
                ..Default::default()
            },
        )),
    );
    match recv_v2(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::CoreModeOp(res)) => {
            assert_eq!(res.payload.mode, "ENFORCE");
            assert!(!res.payload.observe_compiled_in, "T15: OBSERVE must be compiled out of release");
            assert!(!res.payload.banner_required);
        }
        other => panic!("unexpected core.mode get response: {other:?}"),
    }

    // Attempting core.mode set OBSERVE on release binary MUST return ProtocolError!
    send_v2(
        &mut child,
        RequestEnvelope::CoreModeOp(req_fields(
            launch_id,
            Some(epoch),
            4,
            CoreModeRequestPayload {
                op: "set".to_string(),
                mode: Some("OBSERVE".to_string()),
                ..Default::default()
            },
        )),
    );
    match recv_v2(&mut child) {
        ProtocolEnvelope::ProtocolError(err) => {
            assert!(
                err.payload.message.as_str().contains("OBSERVE mode is compiled out"),
                "unexpected error message: {:?}",
                err.payload.message.as_str()
            );
        }
        other => panic!("release binary must reject core.mode set OBSERVE, got {other:?}"),
    }

    // Proposing shell.exec under manual policy MUST STILL return REQUIRE_APPROVAL (never ALLOW / OBSERVE).
    send_v2(
        &mut child,
        RequestEnvelope::PolicySet(req_fields(
            launch_id,
            Some(epoch),
            5,
            PolicySetRequestPayload {
                project_id: "proj-t15".to_string(),
                mode: "manual".to_string(),
                rules: Vec::new(),
                extra_critical_scopes: Vec::new(),
            },
        )),
    );
    assert!(matches!(
        recv_v2(&mut child),
        ProtocolEnvelope::Response(ResponseEnvelope::PolicySet(_))
    ));

    send_v2(
        &mut child,
        RequestEnvelope::EffectPropose(req_fields(
            launch_id,
            Some(epoch),
            6,
            EffectProposeRequestPayload {
                project_id: "proj-t15".to_string(),
                logical_operation_id: "op-t15-release".to_string(),
                effect_class: "shell.exec".to_string(),
                exact_target: "echo release".to_string(),
                input_digest: sha256_hex_str("echo release"),
                principal_id: Some("acp:session:t15".to_string()),
                mediation: Some("MEDIATED".to_string()),
                permission_mode: Some("manual".to_string()),
                ..Default::default()
            },
        )),
    );
    match recv_v2(&mut child) {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(p)) => {
            assert_eq!(p.payload.decision, "REQUIRE_APPROVAL");
            assert_eq!(p.payload.core_mode, None);
            assert_eq!(p.payload.observed_would_decide, None);
        }
        other => panic!("unexpected effect.propose response: {other:?}"),
    }

    drop(child.stdin.take());
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
    let release_bytes = std::fs::read(&release_bin).expect("read release binary bytes");
    let needle = b"observe_mode_dev_only";
    assert!(
        !release_bytes.windows(needle.len()).any(|w| w == needle),
        "T15: release binary must not contain compiled OBSERVE decision strings"
    );
    let _ = std::fs::remove_dir_all(&root);
}
