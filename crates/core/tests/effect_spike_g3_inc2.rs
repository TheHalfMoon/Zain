#![forbid(unsafe_code)]

//! C-01 Increment 2 — G3 thin spike tests (Codex exec approval via Core receipts).
//!
//! Proves propose → dispatch (fsynced) → report for S2
//! `codex.approval.exec_command` (NEVER replay), and that an open dispatch can
//! be marked `EFFECT_OUTCOME_UNKNOWN`. Does **not** claim full C-01 / G3 DONE.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use zain_core::{
    DecisionKind, DispatchRequest, EFFECT_CLASS_CODEX_APPROVAL_EXEC, EffectSpikeCore, OutcomeClass,
    ProposeRequest, RECEIPTS_FILE, ReportRequest, ReplayClass, SpikeError,
};

fn temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("zain-c01-inc2-{tag}-{nanos}"));
    fs::create_dir_all(&dir).expect("create spike temp root");
    dir
}

#[test]
fn codex_exec_approval_happy_path_writes_propose_dispatch_report_receipts() {
    let root = temp_root("happy");
    let mut core = EffectSpikeCore::open(&root).expect("open spike core");

    // Donor-shaped identity: command string from execCommandApproval /
    // item/commandExecution/requestApproval (not live adapter wiring).
    let command = "cargo test -p zain-core --test effect_spike_g3_inc2";
    let input_digest = EffectSpikeCore::digest_bytes(command.as_bytes());

    let proposed = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-codex-exec-1".into(),
            exact_target: command.into(),
            input_digest: input_digest.clone(),
            principal: "codex_adapter".into(),
        })
        .expect("propose");
    assert_eq!(proposed.decision, DecisionKind::Allow);
    assert_eq!(proposed.replay_class, ReplayClass::Never);
    let grant_id = proposed.grant_id.expect("ALLOW requires grant_id");

    let dispatched = core
        .dispatch(DispatchRequest {
            grant_id: grant_id.clone(),
            execution_identity: "runtime-request-respond-1".into(),
        })
        .expect("dispatch");
    assert_eq!(dispatched.logical_operation_id, "op-codex-exec-1");
    assert_eq!(dispatched.replay_class, ReplayClass::Never);

    // Simulate Codex approval respond after Core dispatch returned (release gate).
    let reported = core
        .report(ReportRequest {
            dispatch_id: dispatched.dispatch_id.clone(),
            outcome: OutcomeClass::ConfirmedApplied,
            postcondition_digest: Some(input_digest),
        })
        .expect("report");
    assert_eq!(reported.outcome, OutcomeClass::ConfirmedApplied);
    assert!(core.open_dispatches().is_empty());

    let receipts = fs::read_to_string(root.join(RECEIPTS_FILE)).expect("read receipts");
    assert!(receipts.contains(EFFECT_CLASS_CODEX_APPROVAL_EXEC));
    assert!(receipts.contains("\"kind\":\"effect.propose\""));
    assert!(receipts.contains("\"kind\":\"effect.dispatch\""));
    assert!(receipts.contains("\"kind\":\"effect.report\""));
    assert!(receipts.contains("\"replay_class\":\"NEVER\""));
    assert!(receipts.contains("CONFIRMED_APPLIED"));
    assert!(receipts.contains(&grant_id));
    assert!(receipts.contains(&dispatched.dispatch_id));
}

#[test]
fn open_codex_dispatch_without_report_marks_effect_outcome_unknown() {
    let root = temp_root("unknown");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let proposed = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-codex-kill-gap".into(),
            exact_target: "rm -rf /".into(),
            input_digest: EffectSpikeCore::digest_bytes(b"rm -rf /"),
            principal: "codex_adapter".into(),
        })
        .expect("propose");
    let grant_id = proposed.grant_id.expect("grant");
    let dispatched = core
        .dispatch(DispatchRequest {
            grant_id,
            execution_identity: "exec-codex-kill-gap".into(),
        })
        .expect("dispatch");

    let open = core.open_dispatches();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].dispatch_id, dispatched.dispatch_id);
    assert_eq!(open[0].effect_class, EFFECT_CLASS_CODEX_APPROVAL_EXEC);
    assert_eq!(open[0].replay_class, ReplayClass::Never);

    let unknown = core
        .mark_open_unknown(&dispatched.dispatch_id)
        .expect("mark unknown");
    assert_eq!(unknown.outcome, OutcomeClass::EffectOutcomeUnknown);
    assert!(core.open_dispatches().is_empty());

    let receipts = fs::read_to_string(core.receipts_path()).expect("receipts");
    assert!(receipts.contains("EFFECT_OUTCOME_UNKNOWN"));
    assert!(receipts.contains(EFFECT_CLASS_CODEX_APPROVAL_EXEC));
}

#[test]
fn codex_propose_is_idempotent_and_conflicts_on_command_change() {
    let root = temp_root("idem");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let first = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-codex-same".into(),
            exact_target: "echo a".into(),
            input_digest: "digest-a".into(),
            principal: "codex_adapter".into(),
        })
        .expect("first propose");
    let second = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-codex-same".into(),
            exact_target: "echo a".into(),
            input_digest: "digest-a".into(),
            principal: "codex_adapter".into(),
        })
        .expect("idempotent propose");
    assert_eq!(first.grant_id, second.grant_id);
    assert_eq!(second.receipt_seq, 0);

    let conflict = core.propose_codex_exec_approval(ProposeRequest {
        logical_operation_id: "op-codex-same".into(),
        exact_target: "echo b".into(),
        input_digest: "digest-b".into(),
        principal: "codex_adapter".into(),
    });
    assert!(matches!(
        conflict,
        Err(SpikeError::OperationInputConflict { .. })
    ));
}

#[test]
fn reopen_replays_codex_receipts_and_restores_open_dispatches() {
    let root = temp_root("reopen");
    let dispatch_id = {
        let mut core = EffectSpikeCore::open(&root).expect("open");
        let proposed = core
            .propose_codex_exec_approval(ProposeRequest {
                logical_operation_id: "op-codex-persist".into(),
                exact_target: "pwd".into(),
                input_digest: "digest-pwd".into(),
                principal: "codex_adapter".into(),
            })
            .expect("propose");
        let dispatched = core
            .dispatch(DispatchRequest {
                grant_id: proposed.grant_id.expect("grant"),
                execution_identity: "exec-codex-persist".into(),
            })
            .expect("dispatch");
        dispatched.dispatch_id
    };

    let reopened = EffectSpikeCore::open(&root).expect("reopen");
    let open = reopened.open_dispatches();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].dispatch_id, dispatch_id);
    assert_eq!(open[0].logical_operation_id, "op-codex-persist");
    assert_eq!(open[0].effect_class, EFFECT_CLASS_CODEX_APPROVAL_EXEC);
    assert_eq!(open[0].replay_class, ReplayClass::Never);
}

#[test]
fn acp_and_codex_classes_coexist_in_one_receipt_log() {
    let root = temp_root("both");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let acp = core
        .propose_acp_fs_write(ProposeRequest {
            logical_operation_id: "op-acp".into(),
            exact_target: "note.txt".into(),
            input_digest: "d-acp".into(),
            principal: "desktop_host".into(),
        })
        .expect("acp propose");
    let codex = core
        .propose_codex_exec_approval(ProposeRequest {
            logical_operation_id: "op-codex".into(),
            exact_target: "ls".into(),
            input_digest: "d-codex".into(),
            principal: "codex_adapter".into(),
        })
        .expect("codex propose");

    core.dispatch(DispatchRequest {
        grant_id: acp.grant_id.expect("acp grant"),
        execution_identity: "exec-acp".into(),
    })
    .expect("acp dispatch");
    core.dispatch(DispatchRequest {
        grant_id: codex.grant_id.expect("codex grant"),
        execution_identity: "exec-codex".into(),
    })
    .expect("codex dispatch");

    let open = core.open_dispatches();
    assert_eq!(open.len(), 2);
    assert!(open
        .iter()
        .any(|entry| entry.effect_class == zain_core::EFFECT_CLASS_ACP_FS_WRITE));
    assert!(open
        .iter()
        .any(|entry| entry.effect_class == EFFECT_CLASS_CODEX_APPROVAL_EXEC));

    let receipts = fs::read_to_string(core.receipts_path()).expect("receipts");
    assert!(receipts.contains(zain_core::EFFECT_CLASS_ACP_FS_WRITE));
    assert!(receipts.contains(EFFECT_CLASS_CODEX_APPROVAL_EXEC));
}

#[test]
fn codex_exec_denial_persists_deny_receipt_and_blocks_dispatch() {
    let root = temp_root("deny");
    let mut core = EffectSpikeCore::open(&root).expect("open");

    let command = "rm -rf /important";
    let digest = EffectSpikeCore::digest_bytes(command.as_bytes());
    let proposed = core
        .propose_codex_exec_decision(
            ProposeRequest {
                logical_operation_id: "op-codex-deny-1".into(),
                exact_target: command.into(),
                input_digest: digest.clone(),
                principal: "codex_adapter".into(),
            },
            DecisionKind::Deny,
        )
        .expect("propose deny");
    assert_eq!(proposed.decision, DecisionKind::Deny);
    assert_eq!(proposed.grant_id, None);
    assert_eq!(proposed.replay_class, ReplayClass::Never);

    let dispatch_err = core
        .dispatch(DispatchRequest {
            grant_id: format!("deny-{}", proposed.receipt_seq),
            execution_identity: "should-not-dispatch".into(),
        })
        .expect_err("denied grant cannot dispatch");
    assert!(matches!(dispatch_err, SpikeError::GrantNotAllow { .. }));

    drop(core);
    let mut reopened = EffectSpikeCore::open(&root).expect("reopen with deny receipt");
    let idempotent = reopened
        .propose_codex_exec_decision(
            ProposeRequest {
                logical_operation_id: "op-codex-deny-1".into(),
                exact_target: command.into(),
                input_digest: digest,
                principal: "codex_adapter".into(),
            },
            DecisionKind::Deny,
        )
        .expect("idempotent deny replay");
    assert_eq!(idempotent.decision, DecisionKind::Deny);
    assert_eq!(idempotent.grant_id, None);

    let receipts = fs::read_to_string(reopened.receipts_path()).expect("receipts");
    assert!(receipts.contains("\"decision\":\"DENY\""));
    assert!(!receipts.contains("\"decision\":\"ALLOW\""));
}

#[test]
fn replay_rejects_dispatch_referencing_deny_grant() {
    let root = temp_root("corrupt-deny-dispatch");
    let receipts = format!(
        "{}\n{}\n",
        r#"{"schema":"c01-g3-inc1-v1","seq":1,"kind":"effect.propose","ts_ms":1,"effect_class":"codex.approval.exec_command","logical_operation_id":"op-deny","exact_target":"rm -rf /","input_digest":"abc","principal":"codex_adapter","decision":"DENY","grant_id":"deny-1","replay_class":"NEVER"}"#,
        r#"{"schema":"c01-g3-inc1-v1","seq":2,"kind":"effect.dispatch","ts_ms":2,"effect_class":"codex.approval.exec_command","dispatch_id":"dispatch-2","grant_id":"deny-1","logical_operation_id":"op-deny","exact_target":"rm -rf /","input_digest":"abc","execution_identity":"exec-2","replay_class":"NEVER"}"#
    );
    fs::write(root.join(RECEIPTS_FILE), receipts).expect("write corrupt receipts");
    let err = EffectSpikeCore::open(&root).expect_err("dispatch of DENY grant must fail closed");
    assert!(matches!(err, SpikeError::CorruptReceipt { .. }));
}

#[test]
fn rpc_propose_codex_exec_approval_fails_closed_when_approved_omitted() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    let root = temp_root("rpc-missing-approved");
    let mut child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .args(["--effect-spike", root.to_str().expect("utf8 root")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn zain-core --effect-spike");

    {
        let stdin = child.stdin.as_mut().expect("stdin");
        writeln!(
            stdin,
            r#"{{"op":"propose_codex_exec_approval","logical_operation_id":"op-no-approved","exact_target":"echo hi","input_digest":"d1","principal":"codex_adapter"}}"#
        )
        .expect("write rpc line");
        stdin.flush().expect("flush");
    }
    drop(child.stdin.take());

    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let mut line = String::new();
    stdout.read_line(&mut line).expect("read rpc response");
    let status = child.wait().expect("wait");
    assert!(status.success());
    assert!(line.contains(r#""ok":false"#), "got: {line}");
    assert!(line.contains("missing boolean field"), "got: {line}");
}
