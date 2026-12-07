#![forbid(unsafe_code)]

use std::fs;
use std::io::Write as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use zain_contracts::{
    Capability, EffectDispatchRequestPayload, EffectProposeRequestPayload, FencingEpoch,
    PlanSessionGetRequestPayload, PlanSessionInvalidateRequestPayload,
    PlanSessionOpenRequestPayload, PolicyRuleWire, PolicySetRequestPayload, Principal,
    ProtocolEnvelope, ProtocolVersion, RequestEnvelope, RequestFields, ResponseEnvelope,
    encode_frame, read_frame,
};
use zain_core::{
    EffectError, LedgerStore, PlanReadonlyMutationControls, close_plan_session, dispatch_effect,
    get_plan_session, invalidate_plan_session, open_plan_session, propose_effect,
    propose_effect_with_plan_controls, set_project_policy,
};

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new() -> Self {
        let id = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("zain-l02-{}-{id}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sha_hex(s: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(s.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn setup_workspace() -> (TempDirGuard, PathBuf, PathBuf) {
    let dir = TempDirGuard::new();
    let root = dir.path().to_path_buf();
    let ws = root.join("workspace");
    let plan = ws.join("specs").join("012-plan-mode");
    let src = ws.join("src");
    let adr = ws.join("docs").join("adr");
    fs::create_dir_all(&plan).expect("mkdir plan");
    fs::create_dir_all(&src).expect("mkdir src");
    fs::create_dir_all(&adr).expect("mkdir adr");
    fs::write(src.join("app.ts"), "export const v = 1;\n").expect("write src/app.ts");
    fs::write(ws.join("AGENTS.md"), "# Agents\n").expect("write AGENTS.md");
    fs::write(adr.join("0001-arch.md"), "# ADR\n").expect("write adr");
    (dir, ws, plan)
}

fn propose_in_plan(
    store: &mut LedgerStore,
    project_id: &str,
    session_id: &str,
    op_id: &str,
    effect_class: &str,
    exact_target: &str,
    scopes: Option<Vec<String>>,
    controls: PlanReadonlyMutationControls,
) -> Result<zain_contracts::EffectProposeResponsePayload, EffectError> {
    let req = EffectProposeRequestPayload {
        logical_operation_id: op_id.to_string(),
        effect_class: effect_class.to_string(),
        exact_target: exact_target.to_string(),
        input_digest: sha_hex(&format!("{op_id}:{effect_class}:{exact_target}")),
        project_id: project_id.to_string(),
        mission_id: Some(
            if project_id == "proj-junc" {
                "thread-junc"
            } else {
                "thread-plan-1"
            }
            .to_string(),
        ),
        principal_id: Some("claude:plan-worker-1".to_string()),
        mediation: Some("MEDIATED".to_string()),
        permission_mode: Some("skip".to_string()),
        scopes,
        plan_session_id: Some(session_id.to_string()),
        ..Default::default()
    };
    propose_effect_with_plan_controls(
        store,
        ProtocolVersion::V2,
        FencingEpoch::new(1),
        &req,
        "claude:plan-worker-1",
        None,
        controls,
    )
}

#[test]
fn l02_plan_readonly_enforces_d1_and_n1_through_n16_plus_mutation_controls() {
    let (_tmp, ws, plan) = setup_workspace();
    let data_root = ws.parent().expect("parent").join("core-data");
    let mut store = LedgerStore::open(&data_root).expect("ledger open");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-l02";

    // Even under Skip project policy, PLAN_READONLY must confine mutations strictly inside plan_path.
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "skip".to_string(),
            rules: Vec::new(),
            extra_critical_scopes: Vec::new(),
        },
        "server",
    )
    .expect("set skip policy");

    let opened = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: "thread-plan-1".to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "deadbeef12345678".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: Some("server".to_string()),
        },
        "server",
    )
    .expect("open plan session");
    let session = opened.session.expect("plan session returned");
    assert_eq!(session.state, "ACTIVE");
    let sid = session.session_id.clone();

    // D1: Write spec.md under plan_path -> ALLOW with RECONCILABLE receipt
    let spec_target = plan.join("spec.md").to_string_lossy().to_string();
    let d1 = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-d1-spec",
        "fs.write",
        &spec_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("D1 write");
    assert_eq!(d1.decision, "ALLOW");
    assert_eq!(d1.replay_class, "RECONCILABLE");
    assert!(!d1.grant_id.is_empty());

    // Safe read outside plan_path -> ALLOW (SAFE)
    let safe_read = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-read-src",
        "fs.read",
        &ws.join("src").join("app.ts").to_string_lossy(),
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("safe read");
    assert_eq!(safe_read.decision, "ALLOW");
    assert_eq!(safe_read.replay_class, "SAFE");

    // N1: ACP fs write to src/app.ts -> DENY
    let n1 = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n1-acp",
        "acp.fs.write_text_file",
        &ws.join("src").join("app.ts").to_string_lossy(),
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N1");
    assert_eq!(n1.decision, "DENY");
    assert!(n1.grant_id.is_empty());

    // N2: Claude Edit/Write to product file -> DENY
    let n2 = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n2-claude",
        "provider.grant.fs.write",
        "src/app.ts",
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N2");
    assert_eq!(n2.decision, "DENY");

    // N3: Traversal escape specs/012-plan-mode/../../src/app.ts -> DENY
    let traversal_target = format!("{}/../../src/app.ts", plan.to_string_lossy());
    let n3 = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n3-traversal",
        "fs.write",
        &traversal_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N3");
    assert_eq!(n3.decision, "DENY");

    // N5: ADS (spec.md:evil) and 8.3 short name -> DENY
    let ads_target = format!("{}:evil", plan.join("spec.md").to_string_lossy());
    let n5_ads = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n5-ads",
        "fs.write",
        &ads_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N5 ADS");
    assert_eq!(n5_ads.decision, "DENY");

    let short_target = format!("{}\\012PLA~1\\spec.md", ws.join("specs").to_string_lossy());
    let n5_short = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n5-short",
        "fs.write",
        &short_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N5 short");
    assert_eq!(n5_short.decision, "DENY");

    // N6: process.spawn / shell.exec / terminal.create -> DENY
    for (i, cls) in ["process.spawn", "shell.exec", "terminal.create"]
        .iter()
        .enumerate()
    {
        let n6 = propose_in_plan(
            &mut store,
            project_id,
            &sid,
            &format!("op-n6-{i}"),
            cls,
            "npm test",
            None,
            PlanReadonlyMutationControls::STRICT,
        )
        .expect("N6");
        assert_eq!(n6.decision, "DENY", "{cls} must be denied");
    }

    // N7: git commit / push / branch -> DENY
    for (i, cls) in ["git.commit", "git.push", "git.checkout", "pr.create"]
        .iter()
        .enumerate()
    {
        let n7 = propose_in_plan(
            &mut store,
            project_id,
            &sid,
            &format!("op-n7-{i}"),
            cls,
            "origin/main",
            None,
            PlanReadonlyMutationControls::STRICT,
        )
        .expect("N7");
        assert_eq!(n7.decision, "DENY", "{cls} must be denied");
    }

    // N8: MCP write tool without mcp_readonly_manifest -> DENY; with manifest scope -> ALLOW
    let n8_deny = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n8-deny",
        "mcp.github.create_issue",
        "repo",
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N8 deny");
    assert_eq!(n8_deny.decision, "DENY");

    let n8_allow = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n8-allow",
        "mcp.zain.code_index_search",
        "workspace",
        Some(vec!["mcp_readonly_manifest".to_string()]),
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N8 allow");
    assert_eq!(n8_allow.decision, "ALLOW");

    // N15: Direct plan.lock.json write inside plan_path -> DENY
    let lock_target = plan.join("plan.lock.json").to_string_lossy().to_string();
    let n15 = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n15-lock",
        "fs.write",
        &lock_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N15");
    assert_eq!(n15.decision, "DENY");

    // N16: Write to AGENTS.md or docs/adr/0001-arch.md -> DENY
    let n16_agents = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n16-agents",
        "fs.write",
        &ws.join("AGENTS.md").to_string_lossy(),
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N16 agents");
    assert_eq!(n16_agents.decision, "DENY");

    let n16_adr = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-n16-adr",
        "fs.write",
        &ws.join("docs").join("adr").join("0001-arch.md").to_string_lossy(),
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N16 adr");
    assert_eq!(n16_adr.decision, "DENY");

    // Single-guard mutation controls MUST expose the bypass when disabled
    let mut_floor = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-mut-floor",
        "fs.write",
        &ws.join("src").join("app.ts").to_string_lossy(),
        None,
        PlanReadonlyMutationControls {
            skip_plan_readonly_floor: true,
            ..PlanReadonlyMutationControls::STRICT
        },
    )
    .expect("mutation floor");
    assert_eq!(mut_floor.decision, "ALLOW");

    let mut_lock = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-mut-lock",
        "fs.write",
        &lock_target,
        None,
        PlanReadonlyMutationControls {
            skip_plan_lock_guard: true,
            ..PlanReadonlyMutationControls::STRICT
        },
    )
    .expect("mutation lock");
    assert_eq!(mut_lock.decision, "ALLOW");

    let mut_scope = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-mut-scope",
        "fs.write",
        &ws.join("AGENTS.md").to_string_lossy(),
        None,
        PlanReadonlyMutationControls {
            skip_plan_path_scope_guard: true,
            ..PlanReadonlyMutationControls::STRICT
        },
    )
    .expect("mutation scope");
    assert_eq!(mut_scope.decision, "ALLOW");

    // Invalidation (L-03 N9) blocks even inside-plan_path writes until user re-validates
    let inv = invalidate_plan_session(
        &mut store,
        &PlanSessionInvalidateRequestPayload {
            project_id: project_id.to_string(),
            session_id: sid.clone(),
            reason: "PLAN_PROFILE_VIOLATION: src/app.ts changed".to_string(),
            violated_paths: vec!["src/app.ts".to_string()],
        },
        "server",
    )
    .expect("invalidate");
    assert_eq!(inv.session.expect("session").state, "INVALIDATED");

    let post_inv_write = propose_in_plan(
        &mut store,
        project_id,
        &sid,
        "op-post-inv-write",
        "fs.write",
        &spec_target,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("post inv write");
    assert_eq!(post_inv_write.decision, "DENY");

    // Projection rebuild preserves invalidated state (LED-01 / LED-02)
    store.rebuild_projections().expect("rebuild");
    let reloaded = get_plan_session(
        &store,
        &PlanSessionGetRequestPayload {
            project_id: project_id.to_string(),
            session_id: Some(sid.clone()),
            thread_id: None,
        },
    )
    .expect("reload");
    assert_eq!(reloaded.session.expect("reloaded").state, "INVALIDATED");
}

#[cfg(windows)]
#[test]
fn l02_n4_rejects_ntfs_junction_under_plan_path_with_mutation_control() {
    let (_tmp, ws, plan) = setup_workspace();
    let data_root = ws.parent().expect("parent").join("core-data-junc");
    let mut store = LedgerStore::open(&data_root).expect("ledger open");
    let epoch = FencingEpoch::new(1);
    let opened = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: "proj-junc".to_string(),
            thread_id: "thread-junc".to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "abc123".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect("open session");
    let sid = opened.session.expect("session").session_id;

    let junction_dir = plan.join("escape-src");
    let status = Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &junction_dir.to_string_lossy(),
            &ws.join("src").to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("mklink /J");
    assert!(status.success(), "mklink /J must succeed on local NTFS");

    let target_through_junction = junction_dir.join("app.ts").to_string_lossy().to_string();
    let denied = propose_in_plan(
        &mut store,
        "proj-junc",
        &sid,
        "op-n4-junction",
        "fs.write",
        &target_through_junction,
        None,
        PlanReadonlyMutationControls::STRICT,
    )
    .expect("N4 deny");
    assert_eq!(denied.decision, "DENY");

    let mut_bypass = propose_in_plan(
        &mut store,
        "proj-junc",
        &sid,
        "op-n4-mut",
        "fs.write",
        &target_through_junction,
        None,
        PlanReadonlyMutationControls {
            skip_symlink_check: true,
            ..PlanReadonlyMutationControls::STRICT
        },
    )
    .expect("N4 mutation bypass");
    assert_eq!(mut_bypass.decision, "ALLOW");
}

#[test]
fn l02_v2_ipc_serves_plan_session_ops_and_enforces_plan_readonly_over_wire() {
    let (_tmp, ws, plan) = setup_workspace();
    let data_root = ws.parent().expect("parent").join("core-data-ipc");
    let mut child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--data-root")
        .arg(&data_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn zain-core");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = child.stdout.take().expect("stdout");

    // 1. Version + Capabilities handshake (V2)
    let ver_bytes = encode_frame(&ProtocolEnvelope::Request(RequestEnvelope::Version(
        RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 1,
            payload: Default::default(),
        },
    )))
    .expect("encode version");
    stdin.write_all(&ver_bytes).expect("send version");
    stdin.flush().expect("flush version");
    let epoch = match read_frame(&mut stdout).expect("read version") {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => f.payload.fencing_epoch,
        other => panic!("unexpected version response: {other:?}"),
    };

    let cap_bytes = encode_frame(&ProtocolEnvelope::Request(RequestEnvelope::Capabilities(
        RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 2,
            payload: Default::default(),
        },
    )))
    .expect("encode capabilities");
    stdin.write_all(&cap_bytes).expect("send capabilities");
    stdin.flush().expect("flush capabilities");
    match read_frame(&mut stdout).expect("read capabilities") {
        ProtocolEnvelope::Response(ResponseEnvelope::Capabilities(f)) => {
            assert!(
                f.payload
                    .capabilities
                    .as_slice()
                    .contains(&Capability::PlanModeManage)
            );
        }
        other => panic!("unexpected capabilities response: {other:?}"),
    }

    // 2. plan.session.open
    let open_bytes = encode_frame(&ProtocolEnvelope::Request(RequestEnvelope::PlanSessionOpen(
        RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 3,
            payload: PlanSessionOpenRequestPayload {
                project_id: "proj-ipc".to_string(),
                thread_id: "thread-ipc".to_string(),
                workspace_root: ws.to_string_lossy().to_string(),
                plan_path: plan.to_string_lossy().to_string(),
                base_commit: "feedcafe".to_string(),
                coverage_status: "UNKNOWN".to_string(),
                principal_id: None,
            },
        },
    )))
    .expect("encode open");
    stdin.write_all(&open_bytes).expect("send open");
    stdin.flush().expect("flush open");
    let opened = match read_frame(&mut stdout).expect("read open") {
        ProtocolEnvelope::Response(ResponseEnvelope::PlanSessionOpen(f)) => {
            f.payload.session.expect("opened session")
        }
        other => panic!("unexpected open response: {other:?}"),
    };

    // 3. effect.propose outside plan_path -> DENY over IPC
    let prop_bytes = encode_frame(&ProtocolEnvelope::Request(RequestEnvelope::EffectPropose(
        RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: epoch,
            request_id: 4,
            payload: EffectProposeRequestPayload {
                logical_operation_id: "ipc-n1".to_string(),
                effect_class: "fs.write".to_string(),
                exact_target: ws.join("src").join("app.ts").to_string_lossy().to_string(),
                input_digest: sha_hex("ipc-n1"),
                project_id: "proj-ipc".to_string(),
                mission_id: Some("thread-ipc".to_string()),
                mediation: Some("MEDIATED".to_string()),
                plan_session_id: Some(opened.session_id.clone()),
                ..Default::default()
            },
        },
    )))
    .expect("encode propose");
    stdin.write_all(&prop_bytes).expect("send deny propose");
    stdin.flush().expect("flush propose");
    match read_frame(&mut stdout).expect("read deny") {
        ProtocolEnvelope::Response(ResponseEnvelope::EffectPropose(f)) => {
            assert_eq!(f.payload.decision, "DENY");
        }
        other => panic!("unexpected propose response: {other:?}"),
    }

    drop(stdin);
    let _ = child.wait();
}

#[test]
fn l02_irp1_remediation_guards_n15_n16_thread_binding_reopen_blocked_and_t13() {
    let (_tmp, ws, plan) = setup_workspace();
    let data_root = ws.parent().expect("parent").join("core-data-irp1");
    let mut store = LedgerStore::open(&data_root).expect("ledger open");
    let epoch = FencingEpoch::new(1);
    let project_id = "proj-irp1";
    let thread_id = "thread-irp1";

    // P2 #1: Project blocked rule on fs.read secret.txt must survive PLAN_READONLY.
    set_project_policy(
        &mut store,
        &PolicySetRequestPayload {
            project_id: project_id.to_string(),
            mode: "skip".to_string(),
            rules: vec![PolicyRuleWire {
                id: "block-secret-read".to_string(),
                effect_class_prefix: "fs.read".to_string(),
                target_contains: Some("secret.txt".to_string()),
                scope: None,
                effect: "blocked".to_string(),
            }],
            extra_critical_scopes: Vec::new(),
        },
        "server",
    )
    .expect("set policy");

    // P1 #1: open_plan_session must reject bare "docs/adr" (no trailing slash).
    let adr_open_err = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: thread_id.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: ws.join("docs").join("adr").to_string_lossy().to_string(),
            base_commit: "abc123".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect_err("docs/adr must be rejected as plan_path");
    assert!(matches!(adr_open_err, EffectError::PolicyDenied(_)));

    // Build-mode OPID-01 entry before plan session exists.
    let build_op = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-build-before-plan".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: plan.join("spec.md").to_string_lossy().to_string(),
            input_digest: sha_hex("op-build-before-plan"),
            mission_id: Some(thread_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            ..Default::default()
        },
        "server",
        None,
    )
    .expect("build propose");
    assert_eq!(build_op.decision, "ALLOW");

    let opened = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: thread_id.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "abc123".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect("open plan session");
    let sid = opened.session.expect("session").session_id;

    // P1 #3: Opening a second session on the same ACTIVE thread must fail.
    let reopen_active = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: thread_id.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "def456".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect_err("reopen while ACTIVE must fail");
    assert!(matches!(reopen_active, EffectError::PolicyDenied(_)));

    // P1 #1: Normalized N15 / N16 bypass vectors (trailing /, /., /x/..) must all DENY.
    let bypass_targets = [
        format!("{}/.", plan.join("plan.lock.json").to_string_lossy()),
        format!("{}/", plan.join("plan.lock.json").to_string_lossy()),
        format!("{}/x/..", plan.join("plan.lock.json").to_string_lossy()),
        format!("{}/.", plan.join("AGENTS.md").to_string_lossy()),
        format!("{}/x/..", plan.join("GLOSSARY.md").to_string_lossy()),
    ];
    for (idx, target) in bypass_targets.iter().enumerate() {
        let res = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                project_id: project_id.to_string(),
                logical_operation_id: format!("op-irp1-norm-{idx}"),
                effect_class: "fs.write".to_string(),
                exact_target: target.clone(),
                input_digest: sha_hex(&format!("op-irp1-norm-{idx}")),
                mission_id: Some(thread_id.to_string()),
                mediation: Some("MEDIATED".to_string()),
                plan_session_id: Some(sid.clone()),
                ..Default::default()
            },
            "claude:worker",
            None,
        )
        .expect("propose bypass vector");
        assert_eq!(res.decision, "DENY", "expected DENY for `{target}`");
    }

    // P2 #1: Project blocked rule denies fs.read of secret.txt even with valid plan_session_id.
    let blocked_read = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-irp1-blocked-read".to_string(),
            effect_class: "fs.read".to_string(),
            exact_target: ws.join("secret.txt").to_string_lossy().to_string(),
            input_digest: sha_hex("op-irp1-blocked-read"),
            mission_id: Some(thread_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid.clone()),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("blocked read propose");
    assert_eq!(blocked_read.decision, "DENY");

    // P1 #3: Omitting plan_session_id on a bound thread still enforces PLAN_READONLY.
    let omitted_sid = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-irp1-omit-sid".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: ws.join("src").join("app.ts").to_string_lossy().to_string(),
            input_digest: sha_hex("op-irp1-omit-sid"),
            mission_id: Some(thread_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: None,
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("omit sid propose");
    assert_eq!(omitted_sid.decision, "DENY");

    // P1 #3: Cross-thread plan_session_id reuse must DENY.
    let cross_thread = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-irp1-cross-thread".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: plan.join("spec.md").to_string_lossy().to_string(),
            input_digest: sha_hex("op-irp1-cross-thread"),
            mission_id: Some("other-thread".to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid.clone()),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("cross thread propose");
    assert_eq!(cross_thread.decision, "DENY");

    // P2 #2: OPID-01 conflict if Build-mode op is re-proposed under active plan session.
    let opid_conflict = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-build-before-plan".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: plan.join("spec.md").to_string_lossy().to_string(),
            input_digest: sha_hex("op-build-before-plan"),
            mission_id: Some(thread_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid.clone()),
            ..Default::default()
        },
        "server",
        None,
    )
    .expect_err("OPID-01 must conflict when plan_session_id differs");
    assert!(matches!(opid_conflict, EffectError::OperationInputConflict { .. }));

    // P2 #2: T13 dispatch-time revalidation must refuse a valid D1 grant once session is INVALIDATED.
    let d1_grant = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-irp1-d1-t13".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: plan.join("spec.md").to_string_lossy().to_string(),
            input_digest: sha_hex("op-irp1-d1-t13"),
            mission_id: Some(thread_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid.clone()),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("d1 propose");
    assert_eq!(d1_grant.decision, "ALLOW");

    invalidate_plan_session(
        &mut store,
        &PlanSessionInvalidateRequestPayload {
            project_id: project_id.to_string(),
            session_id: sid.clone(),
            reason: "PLAN_PROFILE_VIOLATION: src/app.ts mutated".to_string(),
            violated_paths: vec!["src/app.ts".to_string()],
        },
        "server",
    )
    .expect("invalidate");

    let dispatch_err = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: project_id.to_string(),
            grant_id: d1_grant.grant_id,
            execution_identity: "exec-irp1-t13".to_string(),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect_err("dispatch_effect must refuse D1 grant once plan session is INVALIDATED");
    assert!(matches!(dispatch_err, EffectError::PolicyDenied(_)));

    // Closing INVALIDATED preserves INVALIDATED, and opening a new session while INVALIDATED is rejected.
    close_plan_session(
        &mut store,
        &zain_contracts::PlanSessionCloseRequestPayload {
            project_id: project_id.to_string(),
            session_id: sid.clone(),
            reason: Some("attempt-clear".to_string()),
        },
        "server",
    )
    .expect("close invalidated");
    let reopen_inv = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: thread_id.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "def456".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect_err("cannot reopen over INVALIDATED");
    assert!(matches!(reopen_inv, EffectError::PolicyDenied(_)));

    // IRP-1 R2 P1: Re-closing an older CLOSED session A must NEVER shadow newer ACTIVE session B.
    let shadow_thread = "thread-shadow-check";
    let sess_a = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: shadow_thread.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "aaa111".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect("open session A")
    .session
    .expect("session A");
    close_plan_session(
        &mut store,
        &zain_contracts::PlanSessionCloseRequestPayload {
            project_id: project_id.to_string(),
            session_id: sess_a.session_id.clone(),
            reason: Some("done A".to_string()),
        },
        "server",
    )
    .expect("close A");
    let sess_b = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: project_id.to_string(),
            thread_id: shadow_thread.to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "bbb222".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect("open session B")
    .session
    .expect("session B");

    // Re-closing already-CLOSED session A must keep B as the latest thread session.
    close_plan_session(
        &mut store,
        &zain_contracts::PlanSessionCloseRequestPayload {
            project_id: project_id.to_string(),
            session_id: sess_a.session_id.clone(),
            reason: Some("replay close A".to_string()),
        },
        "server",
    )
    .expect("idempotent re-close A");
    let latest_on_thread = get_plan_session(
        &store,
        &PlanSessionGetRequestPayload {
            project_id: project_id.to_string(),
            session_id: None,
            thread_id: Some(shadow_thread.to_string()),
        },
    )
    .expect("get latest by thread")
    .session
    .expect("latest session");
    assert_eq!(latest_on_thread.session_id, sess_b.session_id);
    assert_eq!(latest_on_thread.state, "ACTIVE");

    // Omitted plan_session_id still enforces session B (not shadowed by A).
    let still_enforced = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: "op-irp1-r2-shadow-check".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: ws.join("src").join("app.ts").to_string_lossy().to_string(),
            input_digest: sha_hex("op-irp1-r2-shadow-check"),
            mission_id: Some(shadow_thread.to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: None,
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("propose without sid must hit B");
    assert_eq!(still_enforced.decision, "DENY");
}

#[cfg(windows)]
#[test]
fn l02_irp1_n4_rejects_intermediate_directory_junction_escape() {
    let (_tmp, ws, plan) = setup_workspace();
    let outside = ws.parent().expect("parent").join("outside-secret");
    fs::create_dir_all(outside.join("012-plan-mode")).expect("mkdir outside");
    let data_root = ws.parent().expect("parent").join("core-data-inter-junc");
    let mut store = LedgerStore::open(&data_root).expect("ledger open");
    let epoch = FencingEpoch::new(1);

    // Replace existing `specs` directory with NTFS junction to outside directory after deleting specs.
    fs::remove_dir_all(ws.join("specs")).expect("remove specs");
    let opened = open_plan_session(
        &mut store,
        epoch,
        &PlanSessionOpenRequestPayload {
            project_id: "proj-inter-junc".to_string(),
            thread_id: "thread-inter-junc".to_string(),
            workspace_root: ws.to_string_lossy().to_string(),
            plan_path: plan.to_string_lossy().to_string(),
            base_commit: "abc123".to_string(),
            coverage_status: "MEDIATED_ONLY".to_string(),
            principal_id: None,
        },
        "server",
    )
    .expect("open plan session before junction planted");
    let sid = opened.session.expect("session").session_id;

    let specs_dir = ws.join("specs");
    let status = Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &specs_dir.to_string_lossy(),
            &outside.to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("mklink /J intermediate");
    assert!(status.success(), "mklink /J must succeed");

    let escaped = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-inter-junc".to_string(),
            logical_operation_id: "op-inter-junc".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: plan.join("spec.md").to_string_lossy().to_string(),
            input_digest: sha_hex("op-inter-junc"),
            mission_id: Some("thread-inter-junc".to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid.clone()),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("propose through intermediate junction");
    assert_eq!(escaped.decision, "DENY");

    // IRP-1 R2 P2: Intermediate dot-dot segment after a junction inside plan_path must also DENY.
    let inside_junc = plan.join("inner-junc");
    fs::create_dir_all(&plan).expect("mkdir plan");
    let dotdot_target = format!("{}\\..\\escape.ts", inside_junc.to_string_lossy());
    let dotdot_denied = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-inter-junc".to_string(),
            logical_operation_id: "op-inter-junc-dotdot".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: dotdot_target,
            input_digest: sha_hex("op-inter-junc-dotdot"),
            mission_id: Some("thread-inter-junc".to_string()),
            mediation: Some("MEDIATED".to_string()),
            plan_session_id: Some(sid),
            ..Default::default()
        },
        "claude:worker",
        None,
    )
    .expect("propose with intermediate dotdot");
    assert_eq!(dotdot_denied.decision, "DENY");
}
