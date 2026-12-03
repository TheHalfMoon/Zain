#![forbid(unsafe_code)]

//! C-01 Inc5: JSONL effect-spike RPC over stdin/stdout for product CoreBridge.
//!
//! Separate from protocol-v1 framed Health (still the default `zain-core` mode).
//! Invoked as: `zain-core --effect-spike <receipts-root>`
//!
//! This is the thin Trusted Core authority path for propose/dispatch/report
//! until C-02 adds direction-tagged protocol kinds. Not the product rusqlite
//! ledger (C-03).

use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use crate::data_root_lock::DataRootLock;
use crate::effect_spike::{
    DecisionKind, DispatchRequest, EffectSpikeCore, OutcomeClass, ProposeRequest, ReportRequest,
    SpikeError,
};
use crate::fencing_epoch_store::mint_fencing_epoch;
use zain_contracts::FencingEpoch;

#[derive(Debug)]
enum RpcError {
    Io(String),
    Spike(SpikeError),
    UnknownCommand(String),
    BadJson(String),
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(detail) => write!(f, "io: {detail}"),
            Self::Spike(error) => write!(f, "spike: {error}"),
            Self::UnknownCommand(name) => write!(f, "unknown command: {name}"),
            Self::BadJson(detail) => write!(f, "bad json: {detail}"),
        }
    }
}

fn write_line(stdout: &mut impl Write, line: &str) -> Result<(), RpcError> {
    stdout
        .write_all(line.as_bytes())
        .and_then(|_| stdout.write_all(b"\n"))
        .and_then(|_| stdout.flush())
        .map_err(|error| RpcError::Io(error.to_string()))
}

fn json_get_str<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<&'a str, RpcError> {
    object
        .get(key)
        .and_then(|value| value.as_str())
        .ok_or_else(|| RpcError::BadJson(format!("missing string field `{key}`")))
}

fn handle_command(
    core: &mut EffectSpikeCore,
    fencing_epoch: FencingEpoch,
    command: &serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, RpcError> {
    let op = json_get_str(command, "op")?;
    match op {
        "propose_acp_fs_write" => {
            let result = core
                .propose_acp_fs_write(ProposeRequest {
                    logical_operation_id: json_get_str(command, "logical_operation_id")?
                        .to_string(),
                    exact_target: json_get_str(command, "exact_target")?.to_string(),
                    input_digest: json_get_str(command, "input_digest")?.to_string(),
                    principal: json_get_str(command, "principal")?.to_string(),
                })
                .map_err(RpcError::Spike)?;
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "logical_operation_id": result.logical_operation_id,
                "decision": result.decision.as_str(),
                "grant_id": result.grant_id,
                "replay_class": result.replay_class.as_str(),
                "receipt_seq": result.receipt_seq,
            }))
        }
        "propose_codex_exec_approval" => {
            let approved = match command.get("approved") {
                None => {
                    return Err(RpcError::BadJson(
                        "missing boolean field `approved`".to_string(),
                    ));
                }
                Some(value) => value.as_bool().ok_or_else(|| {
                    RpcError::BadJson("field `approved` must be a boolean".to_string())
                })?,
            };
            let decision = if approved {
                DecisionKind::Allow
            } else {
                DecisionKind::Deny
            };
            let result = core
                .propose_codex_exec_decision(
                    ProposeRequest {
                        logical_operation_id: json_get_str(command, "logical_operation_id")?
                            .to_string(),
                        exact_target: json_get_str(command, "exact_target")?.to_string(),
                        input_digest: json_get_str(command, "input_digest")?.to_string(),
                        principal: json_get_str(command, "principal")?.to_string(),
                    },
                    decision,
                )
                .map_err(RpcError::Spike)?;
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "logical_operation_id": result.logical_operation_id,
                "decision": result.decision.as_str(),
                "grant_id": result.grant_id,
                "replay_class": result.replay_class.as_str(),
                "receipt_seq": result.receipt_seq,
            }))
        }
        "dispatch" => {
            let result = core
                .dispatch(DispatchRequest {
                    grant_id: json_get_str(command, "grant_id")?.to_string(),
                    execution_identity: json_get_str(command, "execution_identity")?.to_string(),
                })
                .map_err(RpcError::Spike)?;
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "dispatch_id": result.dispatch_id,
                "grant_id": result.grant_id,
                "logical_operation_id": result.logical_operation_id,
                "replay_class": result.replay_class.as_str(),
                "receipt_seq": result.receipt_seq,
            }))
        }
        "report" => {
            let outcome_raw = json_get_str(command, "outcome")?;
            let outcome = match outcome_raw {
                "CONFIRMED_APPLIED" => OutcomeClass::ConfirmedApplied,
                "CONFIRMED_NOT_APPLIED" => OutcomeClass::ConfirmedNotApplied,
                "EFFECT_OUTCOME_UNKNOWN" => OutcomeClass::EffectOutcomeUnknown,
                "FAILED_WITHOUT_EFFECT_PROVEN" => OutcomeClass::FailedWithoutEffectProven,
                other => {
                    return Err(RpcError::BadJson(format!("unknown outcome `{other}`")));
                }
            };
            let postcondition_digest = command
                .get("postcondition_digest")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let result = core
                .report(ReportRequest {
                    dispatch_id: json_get_str(command, "dispatch_id")?.to_string(),
                    outcome,
                    postcondition_digest,
                })
                .map_err(RpcError::Spike)?;
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "dispatch_id": result.dispatch_id,
                "outcome": result.outcome.as_str(),
                "receipt_seq": result.receipt_seq,
            }))
        }
        "reconcile_after_process_loss" => {
            let results = core
                .reconcile_after_process_loss()
                .map_err(RpcError::Spike)?;
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "reports": results.iter().map(|result| serde_json::json!({
                    "dispatch_id": result.dispatch_id,
                    "outcome": result.outcome.as_str(),
                    "receipt_seq": result.receipt_seq,
                })).collect::<Vec<_>>(),
            }))
        }
        "open_dispatches" => {
            let open = core.open_dispatches();
            Ok(serde_json::json!({
                "ok": true,
                "op": op,
                "dispatches": open.iter().map(|item| serde_json::json!({
                    "dispatch_id": item.dispatch_id,
                    "grant_id": item.grant_id,
                    "logical_operation_id": item.logical_operation_id,
                    "effect_class": item.effect_class,
                    "exact_target": item.exact_target,
                    "input_digest": item.input_digest,
                    "execution_identity": item.execution_identity,
                    "replay_class": item.replay_class.as_str(),
                })).collect::<Vec<_>>(),
            }))
        }
        "ping" => Ok(serde_json::json!({
            "ok": true,
            "op": "ping",
            "decision_allow": DecisionKind::Allow.as_str(),
            "root": core.root().display().to_string(),
            "fencing_epoch": fencing_epoch.get(),
        })),
        other => Err(RpcError::UnknownCommand(other.to_string())),
    }
}

pub fn run_effect_spike_rpc(root: PathBuf) -> ExitCode {
    let _lock = match DataRootLock::acquire(&root) {
        Ok(lock) => lock,
        Err(error) => {
            let _ = writeln!(io::stderr(), "effect-spike data-root lock failed: {error}");
            return ExitCode::from(2);
        }
    };
    let fencing_epoch = match mint_fencing_epoch(&root) {
        Ok(epoch) => epoch,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "effect-spike fencing epoch mint failed: {error}"
            );
            return ExitCode::from(2);
        }
    };
    let mut core = match EffectSpikeCore::open(root) {
        Ok(core) => core,
        Err(error) => {
            let _ = writeln!(io::stderr(), "effect-spike open failed: {error}");
            return ExitCode::from(2);
        }
    };

    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                let _ = writeln!(io::stderr(), "stdin read failed: {error}");
                return ExitCode::from(3);
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let parsed: serde_json::Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                let response = serde_json::json!({
                    "ok": false,
                    "error": format!("bad json: {error}"),
                });
                if write_line(&mut stdout, &response.to_string()).is_err() {
                    return ExitCode::from(4);
                }
                continue;
            }
        };
        let object = match parsed.as_object() {
            Some(object) => object,
            None => {
                let response =
                    serde_json::json!({ "ok": false, "error": "command must be a JSON object" });
                if write_line(&mut stdout, &response.to_string()).is_err() {
                    return ExitCode::from(4);
                }
                continue;
            }
        };
        let response = match handle_command(&mut core, fencing_epoch, object) {
            Ok(value) => value,
            Err(error) => serde_json::json!({ "ok": false, "error": error.to_string() }),
        };
        if write_line(&mut stdout, &response.to_string()).is_err() {
            return ExitCode::from(4);
        }
    }
    ExitCode::SUCCESS
}
