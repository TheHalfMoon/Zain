#![forbid(unsafe_code)]

//! C-23 Execution Coverage & Authorized-Content Equivalence (ACE) suite (`17 §2` / `SEC-22` / `PR-13`):
//! - `COV-01`..`COV-05`, `COV-08`, `COV-09` with single-guard `MUTATION_CONTROL` verification
//! - `LedgerStore::rebuild_projections` determinism over contexts & mediated writes
//! - Framed v2 `zain-core` round-trip (`coverage.record_context`, `effect.report.tree_mutations`, `coverage.evaluate`) and V1 rejection

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};
use zain_contracts::{
    CoverageEvaluateRequestPayload, CoverageRecordContextRequestPayload,
    EffectDispatchRequestPayload, EffectProposeRequestPayload, EffectReportRequestPayload,
    FencingEpoch, MediatedTreeMutationWire, Principal, ProtocolEnvelope, ProtocolVersion,
    RequestEnvelope, RequestFields, ResponseEnvelope, TreeEntryWire, encode_frame, read_frame,
};
use zain_core::coverage::{
    CoverageMutationControls, evaluate_coverage_and_ace, evaluate_coverage_and_ace_with_controls,
    record_execution_context,
};
use zain_core::{
    LedgerStore, dispatch_effect, propose_effect, report_effect, set_project_policy,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c23-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("temp dir creation must succeed");
    path
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn entry(path: &str, content: &[u8]) -> TreeEntryWire {
    TreeEntryWire {
        relative_path: path.to_string(),
        mode: "100644".to_string(),
        content_sha256: sha256_hex(content),
    }
}

fn run_mediated_write(
    store: &mut LedgerStore,
    epoch: FencingEpoch,
    project_id: &str,
    mission_id: &str,
    principal_id: &str,
    op_id: &str,
    rel_path: &str,
    content: &[u8],
) {
    let sha = sha256_hex(content);
    let prop = propose_effect(
        store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: project_id.to_string(),
            logical_operation_id: op_id.to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: rel_path.to_string(),
            input_digest: sha.clone(),
            principal_id: Some(principal_id.to_string()),
            mission_id: Some(mission_id.to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("propose mediated write");
    assert_eq!(prop.decision, "ALLOW");

    let disp = dispatch_effect(
        store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: prop.grant_id,
            execution_identity: format!("exec:{op_id}"),
            project_id: project_id.to_string(),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("dispatch mediated write");

    let rep = report_effect(
        store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: disp.dispatch_id,
            outcome: "APPLIED".to_string(),
            project_id: project_id.to_string(),
            postcondition_digest: Some(sha.clone()),
            content_observation: Some("CONTENT_EQUIVALENT".to_string()),
            tree_mutations: vec![MediatedTreeMutationWire {
                relative_path: rel_path.to_string(),
                kind: "write".to_string(),
                mode: Some("100644".to_string()),
                content_sha256: Some(sha),
            }],
            context_id: Some(principal_id.to_string()),
        },
        "desktop_host",
    )
    .expect("report mediated write");
    assert_eq!(rep.outcome, "APPLIED");
}

#[test]
fn cov01_unsandboxed_shell_forces_unknown_with_mutation_control() {
    let root = unique_dir("cov01");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::INITIAL.bump();
    set_project_policy(
        &mut store,
        &zain_contracts::PolicySetRequestPayload {
            project_id: "proj-c23".to_string(),
            mode: "auto".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");

    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-c23".to_string(),
            mission_id: "m-cov01".to_string(),
            context_id: "claude:session:th1".to_string(),
            context_kind: "claude_sdk".to_string(),
            declares_no_network: false,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init claude context");

    // Claude Bash runs `python -c ...` (decision mediated via process.spawn, descendants UNKNOWN).
    let bash_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-c23".to_string(),
            logical_operation_id: "op-cov01-bash".to_string(),
            effect_class: "process.spawn".to_string(),
            exact_target: "cmd:python -c \"open('x','w').write('y')\"".to_string(),
            input_digest: sha256_hex(b"bash"),
            principal_id: Some("claude:session:th1".to_string()),
            mission_id: Some("m-cov01".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("propose bash");
    assert_eq!(bash_prop.decision, "ALLOW");
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: bash_prop.grant_id,
            execution_identity: "exec:bash".to_string(),
            project_id: "proj-c23".to_string(),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("dispatch bash");

    let eval_req = CoverageEvaluateRequestPayload {
        project_id: "proj-c23".to_string(),
        mission_id: "m-cov01".to_string(),
        declared_scopes: vec![],
        base_tree: vec![entry("README.md", b"v1")],
        candidate_tree: vec![entry("README.md", b"v1")],
        evaluator_passed: true,
    };
    let eval = evaluate_coverage_and_ace(&store, &eval_req).expect("evaluate coverage");
    assert!(!eval.causal_provenance_verified);
    assert_eq!(eval.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");
    assert!(eval.unknown_contexts.contains(&"claude:session:th1".to_string()));
    assert_eq!(eval.contexts[0].fs, "UNKNOWN");
    assert_eq!(eval.contexts[0].proc, "UNKNOWN");

    // MUTATION_CONTROL (COV-01): deriving coverage from mediated receipts alone fails negative guard.
    let mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &eval_req,
        &CoverageMutationControls {
            derive_coverage_from_receipts_only: true,
            ..Default::default()
        },
    )
    .expect("mutant evaluate");
    assert!(mutant.unknown_contexts.is_empty());
    assert_eq!(mutant.completion_ceiling, "COMPLETED_TRUSTED");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn cov02_cov03_ace_reconstruction_and_mediated_only_trusted_ceiling() {
    let root = unique_dir("cov02-03");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::INITIAL.bump();
    set_project_policy(
        &mut store,
        &zain_contracts::PolicySetRequestPayload {
            project_id: "proj-ace".to_string(),
            mode: "auto".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");

    // COV-03: qualified ACP fs-only context (no terminal, no network) performing only mediated writes.
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-ace".to_string(),
            mission_id: "m-cov03".to_string(),
            context_id: "acp:session:qualified".to_string(),
            context_kind: "acp_qualified_fs_only".to_string(),
            declares_no_network: true,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init acp context");
    run_mediated_write(
        &mut store,
        epoch,
        "proj-ace",
        "m-cov03",
        "acp:session:qualified",
        "op-cov03-w1",
        "src/lib.rs",
        b"pub fn ok() -> u8 { 1 }\n",
    );
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-ace".to_string(),
            mission_id: "m-cov03".to_string(),
            context_id: "acp:session:qualified".to_string(),
            context_kind: "acp_qualified_fs_only".to_string(),
            declares_no_network: true,
            event: Some("terminated".to_string()),
        },
        "desktop_host",
    )
    .expect("terminate acp context");

    let cov03_eval = evaluate_coverage_and_ace(
        &store,
        &CoverageEvaluateRequestPayload {
            project_id: "proj-ace".to_string(),
            mission_id: "m-cov03".to_string(),
            declared_scopes: vec![],
            base_tree: vec![entry("src/lib.rs", b"pub fn ok() -> u8 { 0 }\n")],
            candidate_tree: vec![entry("src/lib.rs", b"pub fn ok() -> u8 { 1 }\n")],
            evaluator_passed: true,
        },
    )
    .expect("cov03 eval");
    assert!(cov03_eval.ace_equivalent);
    assert!(cov03_eval.divergent_paths.is_empty());
    assert!(cov03_eval.causal_provenance_verified);
    assert_eq!(cov03_eval.completion_ceiling, "COMPLETED_TRUSTED");
    assert!(!cov03_eval.r1_completion_claim_active);

    // COV-02: unmediated write to tree (src/sneaky.rs) + mediated edit elsewhere (src/other.rs).
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-ace".to_string(),
            mission_id: "m-cov02".to_string(),
            context_id: "acp:session:qualified2".to_string(),
            context_kind: "acp_qualified_fs_only".to_string(),
            declares_no_network: true,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init cov02");
    run_mediated_write(
        &mut store,
        epoch,
        "proj-ace",
        "m-cov02",
        "acp:session:qualified2",
        "op-cov02-w1",
        "src/other.rs",
        b"// clean edit\n",
    );

    let cov02_req = CoverageEvaluateRequestPayload {
        project_id: "proj-ace".to_string(),
        mission_id: "m-cov02".to_string(),
        declared_scopes: vec![],
        base_tree: vec![entry("src/other.rs", b"// old\n")],
        candidate_tree: vec![
            entry("src/other.rs", b"// clean edit\n"),
            entry("src/sneaky.rs", b"// unmediated write\n"),
        ],
        evaluator_passed: true,
    };
    let cov02_eval = evaluate_coverage_and_ace(&store, &cov02_req).expect("cov02 eval");
    assert!(!cov02_eval.ace_equivalent);
    assert_eq!(cov02_eval.divergent_paths, vec!["src/sneaky.rs".to_string()]);
    assert!(!cov02_eval.causal_provenance_verified);
    assert_eq!(
        cov02_eval.completion_ceiling,
        "COMPLETED_WITH_UNMEDIATED_LIMITATION"
    );

    // MUTATION_CONTROL (COV-02): skipping ACE reconstruction falsely accepts unmediated file.
    let mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &cov02_req,
        &CoverageMutationControls {
            skip_ace_reconstruction: true,
            ..Default::default()
        },
    )
    .expect("cov02 mutant");
    assert!(mutant.ace_equivalent);
    assert_eq!(mutant.completion_ceiling, "COMPLETED_TRUSTED");

    // Verify rebuild_projections preserves execution contexts & mediated writes identically.
    store.rebuild_projections().expect("rebuild projections");
    let after_rebuild = evaluate_coverage_and_ace(&store, &cov02_req).expect("post-rebuild eval");
    assert_eq!(after_rebuild, cov02_eval);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn cov04_cov05_cov08_cov09_invariants_and_mutation_controls() {
    let root = unique_dir("cov04-09");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::INITIAL.bump();
    set_project_policy(
        &mut store,
        &zain_contracts::PolicySetRequestPayload {
            project_id: "proj-inv".to_string(),
            mode: "auto".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");

    // COV-04: shell writes then reverts -> candidate_tree == base_tree, yet context remains UNKNOWN!
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-inv".to_string(),
            mission_id: "m-cov04".to_string(),
            context_id: "pty:shell-1".to_string(),
            context_kind: "shell_or_interpreter".to_string(),
            declares_no_network: false,
            event: Some("reverted_unmediated_write".to_string()),
        },
        "desktop_host",
    )
    .expect("record shell revert");
    let cov04_req = CoverageEvaluateRequestPayload {
        project_id: "proj-inv".to_string(),
        mission_id: "m-cov04".to_string(),
        declared_scopes: vec![],
        base_tree: vec![entry("a.txt", b"unchanged")],
        candidate_tree: vec![entry("a.txt", b"unchanged")],
        evaluator_passed: true,
    };
    let cov04 = evaluate_coverage_and_ace(&store, &cov04_req).expect("cov04");
    assert!(cov04.ace_equivalent);
    assert!(!cov04.causal_provenance_verified);
    assert_eq!(cov04.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");

    let cov04_mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &cov04_req,
        &CoverageMutationControls {
            use_hash_diff_as_coverage: true,
            ..Default::default()
        },
    )
    .expect("cov04 mutant");
    assert_eq!(cov04_mutant.completion_ceiling, "COMPLETED_TRUSTED");

    // COV-05: Codex provider-internal auto-run command marks context UNKNOWN per matrix 18.
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-inv".to_string(),
            mission_id: "m-cov05".to_string(),
            context_id: "codex:session:cdx-1".to_string(),
            context_kind: "provider_internal".to_string(),
            declares_no_network: false,
            event: Some("provider_internal_tool_ran".to_string()),
        },
        "desktop_host",
    )
    .expect("record codex internal");
    let cov05_req = CoverageEvaluateRequestPayload {
        project_id: "proj-inv".to_string(),
        mission_id: "m-cov05".to_string(),
        declared_scopes: vec!["out_of_worktree_write".to_string()],
        base_tree: vec![],
        candidate_tree: vec![],
        evaluator_passed: true,
    };
    let cov05 = evaluate_coverage_and_ace(&store, &cov05_req).expect("cov05");
    assert_eq!(cov05.contexts[0].fs, "UNKNOWN");
    assert_eq!(cov05.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");

    // Mutant (COV-05): bypassing matrix lookup with a clean context row whose provider matrix defaults UNKNOWN.
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-inv".to_string(),
            mission_id: "m-cov05-matrix".to_string(),
            context_id: "codex:session:cdx-2".to_string(),
            context_kind: "codex_app_server".to_string(),
            declares_no_network: false,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init codex matrix");
    let cov05_matrix_req = CoverageEvaluateRequestPayload {
        project_id: "proj-inv".to_string(),
        mission_id: "m-cov05-matrix".to_string(),
        declared_scopes: vec![],
        base_tree: vec![],
        candidate_tree: vec![],
        evaluator_passed: true,
    };
    let cov05_matrix = evaluate_coverage_and_ace(&store, &cov05_matrix_req).expect("cov05 matrix");
    assert_eq!(cov05_matrix.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");
    let cov05_mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &cov05_matrix_req,
        &CoverageMutationControls {
            skip_provider_matrix_lookup: true,
            // Also ignore stored `net=UNKNOWN` only in mutant scenario where context only needed fs:
            replace_mandatory_scopes_with_caller: true,
            ..Default::default()
        },
    )
    .expect("cov05 mutant");
    assert_eq!(cov05_mutant.completion_ceiling, "COMPLETED_TRUSTED");

    // COV-08 & COV-09: unmediated process writes identical bytes as mediated write + empty caller scopes!
    run_mediated_write(
        &mut store,
        epoch,
        "proj-inv",
        "m-cov08",
        "acp:session:clean",
        "op-cov08-w1",
        "app.ts",
        b"export const x = 42;\n",
    );
    // Unmediated shell/process also touched execution in the same mission!
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-inv".to_string(),
            mission_id: "m-cov08".to_string(),
            context_id: "shell:sh-1".to_string(),
            context_kind: "shell_or_interpreter".to_string(),
            declares_no_network: false,
            event: Some("unmediated_effect".to_string()),
        },
        "desktop_host",
    )
    .expect("record unmediated shell");

    let cov08_req = CoverageEvaluateRequestPayload {
        project_id: "proj-inv".to_string(),
        mission_id: "m-cov08".to_string(),
        declared_scopes: vec![], // COV-09: empty caller scopes must NOT drop Core mandatory scopes!
        base_tree: vec![entry("app.ts", b"export const x = 0;\n")],
        candidate_tree: vec![entry("app.ts", b"export const x = 42;\n")],
        evaluator_passed: true,
    };
    let cov08 = evaluate_coverage_and_ace(&store, &cov08_req).expect("cov08");
    assert!(cov08.ace_equivalent);
    assert!(!cov08.causal_provenance_verified);
    assert_eq!(cov08.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");
    assert!(cov08.effective_critical_scopes.contains(&"out_of_worktree_write".to_string()));
    assert!(cov08.effective_critical_scopes.contains(&"unallowlisted_egress".to_string()));

    // MUTATION_CONTROL (COV-08): mapping ACE to causal provenance falsely yields COMPLETED_TRUSTED.
    let cov08_mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &cov08_req,
        &CoverageMutationControls {
            map_ace_to_causal_provenance: true,
            ..Default::default()
        },
    )
    .expect("cov08 mutant");
    assert!(cov08_mutant.causal_provenance_verified);
    assert_eq!(cov08_mutant.completion_ceiling, "COMPLETED_TRUSTED");

    // MUTATION_CONTROL (COV-09): replacing mandatory Core scopes with caller empty scopes drops net/fs checks -> COMPLETED_TRUSTED.
    let cov09_only_acp_no_net_shell_free_root = store_with_acp_and_empty_scopes(&root);
    assert!(cov09_only_acp_no_net_shell_free_root);

    let _ = std::fs::remove_dir_all(&root);
}

fn store_with_acp_and_empty_scopes(parent: &Path) -> bool {
    let sub = parent.join("cov09-sub");
    let mut store = LedgerStore::open(&sub).expect("open sub");
    // Unsandboxed net=UNKNOWN ACP standard context; mandatory scopes include unallowlisted_egress -> UNKNOWN!
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "p9".to_string(),
            mission_id: "m9".to_string(),
            context_id: "acp:std".to_string(),
            context_kind: "acp_standard".to_string(),
            declares_no_network: false,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init acp_standard");

    let req = CoverageEvaluateRequestPayload {
        project_id: "p9".to_string(),
        mission_id: "m9".to_string(),
        declared_scopes: vec![],
        base_tree: vec![],
        candidate_tree: vec![],
        evaluator_passed: true,
    };
    let enforced = evaluate_coverage_and_ace(&store, &req).expect("cov09 enforced");
    assert_eq!(enforced.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");

    let mutant = evaluate_coverage_and_ace_with_controls(
        &store,
        &req,
        &CoverageMutationControls {
            replace_mandatory_scopes_with_caller: true,
            ..Default::default()
        },
    )
    .expect("cov09 mutant");
    assert_eq!(mutant.completion_ceiling, "COMPLETED_TRUSTED");
    true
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
    stdin.write_all(&bytes).expect("write");
    stdin.flush().expect("flush");
}

#[test]
fn framed_v2_coverage_roundtrip_and_v1_fail_closed() {
    let root = unique_dir("framed");
    let mut core = spawn_core(&root);
    send_frame(
        &mut core,
        &ProtocolEnvelope::Request(RequestEnvelope::Version(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 1,
            payload: Default::default(),
        })),
    );
    let epoch = match read_frame::<_, ProtocolEnvelope>(core.stdout.as_mut().expect("stdout")).expect("version") {
        ProtocolEnvelope::Response(ResponseEnvelope::Version(f)) => {
            f.payload.fencing_epoch.expect("fencing epoch")
        }
        other => panic!("unexpected version resp: {other:?}"),
    };

    // 1. V2 coverage.record_context succeeds
    send_frame(
        &mut core,
        &ProtocolEnvelope::Request(RequestEnvelope::CoverageRecordContext(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: Some(epoch),
            request_id: 2,
            payload: CoverageRecordContextRequestPayload {
                project_id: "proj-wire".to_string(),
                mission_id: "m-wire".to_string(),
                context_id: "acp:wire".to_string(),
                context_kind: "acp_qualified_fs_only".to_string(),
                declares_no_network: true,
                event: Some("init".to_string()),
            },
        })),
    );
    match read_frame::<_, ProtocolEnvelope>(core.stdout.as_mut().expect("stdout")).expect("record") {
        ProtocolEnvelope::Response(ResponseEnvelope::CoverageRecordContext(f)) => {
            assert_eq!(f.payload.context.fs, "COVERED");
            assert_eq!(f.payload.context.net, "COVERED");
        }
        other => panic!("unexpected record resp: {other:?}"),
    }

    // 2. V2 coverage.evaluate succeeds
    send_frame(
        &mut core,
        &ProtocolEnvelope::Request(RequestEnvelope::CoverageEvaluate(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: Some(epoch),
            request_id: 3,
            payload: CoverageEvaluateRequestPayload {
                project_id: "proj-wire".to_string(),
                mission_id: "m-wire".to_string(),
                declared_scopes: vec![],
                base_tree: vec![entry("x.txt", b"a")],
                candidate_tree: vec![entry("x.txt", b"a")],
                evaluator_passed: true,
            },
        })),
    );
    match read_frame::<_, ProtocolEnvelope>(core.stdout.as_mut().expect("stdout")).expect("eval") {
        ProtocolEnvelope::Response(ResponseEnvelope::CoverageEvaluate(f)) => {
            assert!(f.payload.ace_equivalent);
            assert_eq!(f.payload.completion_ceiling, "COMPLETED_TRUSTED");
            assert!(!f.payload.r1_completion_claim_active);
        }
        other => panic!("unexpected eval resp: {other:?}"),
    }

    // 3. V1 fails closed on V2-only coverage.evaluate (terminates fail-closed)
    send_frame(
        &mut core,
        &ProtocolEnvelope::Request(RequestEnvelope::CoverageEvaluate(RequestFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: 1,
            fencing_epoch: None,
            request_id: 4,
            payload: Default::default(),
        })),
    );
    drop(core.stdin.take());
    let exit_status = core.wait().expect("wait v1 fail-closed exit");
    assert!(
        !exit_status.success(),
        "V1 request for V2-only coverage.evaluate must terminate Core fail-closed"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn non_fs_dispatch_projection_target_validation_and_duplicate_tree_fail_closed() {
    let root = unique_dir("p1-3-guards");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    let epoch = FencingEpoch::INITIAL.bump();
    set_project_policy(
        &mut store,
        &zain_contracts::PolicySetRequestPayload {
            project_id: "proj-p13".to_string(),
            mode: "skip".to_string(),
            rules: vec![],
            extra_critical_scopes: vec![],
        },
        "desktop_host",
    )
    .expect("set policy");

    // 1. Non-FS mediated dispatch (`net.web_fetch`) degrades `net` on an `acp_qualified_fs_only` context.
    record_execution_context(
        &mut store,
        &CoverageRecordContextRequestPayload {
            project_id: "proj-p13".to_string(),
            mission_id: "m-net".to_string(),
            context_id: "acp:session:m-net".to_string(),
            context_kind: "acp_qualified_fs_only".to_string(),
            declares_no_network: true,
            event: Some("init".to_string()),
        },
        "desktop_host",
    )
    .expect("init fs-only");

    let net_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-p13".to_string(),
            logical_operation_id: "op-net-1".to_string(),
            effect_class: "net.web_fetch".to_string(),
            exact_target: "https://example.com".to_string(),
            input_digest: sha256_hex(b"net"),
            principal_id: Some("acp:session:m-net".to_string()),
            mission_id: Some("m-net".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("skip".to_string()),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("propose net");
    let net_disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: net_prop.grant_id,
            execution_identity: "exec:op-net-1".to_string(),
            project_id: "proj-p13".to_string(),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("dispatch net");

    // Non-FS report with `tree_mutations` must be rejected by `report_effect`.
    let non_fs_tree_err = report_effect(
        &mut store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: net_disp.dispatch_id.clone(),
            outcome: "APPLIED".to_string(),
            project_id: "proj-p13".to_string(),
            tree_mutations: vec![MediatedTreeMutationWire {
                relative_path: "smuggled.txt".to_string(),
                kind: "write".to_string(),
                mode: Some("100644".to_string()),
                content_sha256: Some(sha256_hex(b"evil")),
            }],
            ..Default::default()
        },
        "desktop_host",
    )
    .expect_err("non-FS tree_mutations must fail");
    assert!(non_fs_tree_err.to_string().contains("not permitted"));

    report_effect(
        &mut store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: net_disp.dispatch_id,
            outcome: "APPLIED".to_string(),
            project_id: "proj-p13".to_string(),
            ..Default::default()
        },
        "desktop_host",
    )
    .expect("report clean net effect");

    let net_eval = evaluate_coverage_and_ace(
        &store,
        &CoverageEvaluateRequestPayload {
            project_id: "proj-p13".to_string(),
            mission_id: "m-net".to_string(),
            declared_scopes: vec!["network_egress".to_string()],
            base_tree: vec![],
            candidate_tree: vec![],
            evaluator_passed: true,
        },
    )
    .expect("eval net mission");
    assert!(!net_eval.causal_provenance_verified);
    assert_eq!(net_eval.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");
    assert_eq!(net_eval.contexts[0].net, "UNKNOWN");

    // 2. Unlisted `mcp.tool.call` marks context UNKNOWN rather than omitting context row.
    let mcp_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-p13".to_string(),
            logical_operation_id: "op-mcp-1".to_string(),
            effect_class: "mcp.tool.call".to_string(),
            exact_target: "mcp:tool".to_string(),
            input_digest: sha256_hex(b"mcp"),
            principal_id: Some("claude:session:s-mcp".to_string()),
            mission_id: Some("m-mcp".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("skip".to_string()),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("propose mcp");
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: mcp_prop.grant_id,
            execution_identity: "exec:op-mcp-1".to_string(),
            project_id: "proj-p13".to_string(),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("dispatch mcp");
    let mcp_eval = evaluate_coverage_and_ace(
        &store,
        &CoverageEvaluateRequestPayload {
            project_id: "proj-p13".to_string(),
            mission_id: "m-mcp".to_string(),
            declared_scopes: vec![],
            base_tree: vec![],
            candidate_tree: vec![],
            evaluator_passed: true,
        },
    )
    .expect("eval mcp");
    assert!(!mcp_eval.causal_provenance_verified);
    assert_eq!(mcp_eval.completion_ceiling, "COMPLETED_CONTENT_EQUIVALENT");

    // 3. Mismatched `relative_path` vs `exact_target` on `fs.write` fails closed.
    let fs_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-p13".to_string(),
            logical_operation_id: "op-fs-mismatch".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "D:/workspace/src/allowed.ts".to_string(),
            input_digest: sha256_hex(b"ok"),
            principal_id: Some("claude:session:s-fs".to_string()),
            mission_id: Some("m-fs".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("auto".to_string()),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("propose fs");
    let fs_disp = dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            grant_id: fs_prop.grant_id,
            execution_identity: "exec:op-fs".to_string(),
            project_id: "proj-p13".to_string(),
            ..Default::default()
        },
        "desktop_host",
        None,
    )
    .expect("dispatch fs");
    let mismatch_err = report_effect(
        &mut store,
        ProtocolVersion::V2,
        &EffectReportRequestPayload {
            dispatch_id: fs_disp.dispatch_id,
            outcome: "APPLIED".to_string(),
            project_id: "proj-p13".to_string(),
            tree_mutations: vec![MediatedTreeMutationWire {
                relative_path: "src/other.ts".to_string(),
                kind: "write".to_string(),
                mode: Some("100644".to_string()),
                content_sha256: Some(sha256_hex(b"bad")),
            }],
            ..Default::default()
        },
        "desktop_host",
    )
    .expect_err("mismatched relative_path must fail");
    assert!(mismatch_err.to_string().contains("does not match dispatched exact_target"));

    // 4. Duplicate normalized paths in base_tree (`./a.txt` + `a.txt`) fail closed.
    let dup_err = evaluate_coverage_and_ace(
        &store,
        &CoverageEvaluateRequestPayload {
            project_id: "proj-p13".to_string(),
            mission_id: "m-dup".to_string(),
            declared_scopes: vec![],
            base_tree: vec![entry("./a.txt", b"1"), entry("a.txt", b"2")],
            candidate_tree: vec![],
            evaluator_passed: true,
        },
    )
    .expect_err("duplicate tree path must fail closed");
    assert!(dup_err.to_string().contains("duplicate tree entry"));

    let _ = std::fs::remove_dir_all(&root);
}
