#![forbid(unsafe_code)]

//! C-01 G3 thin effect seam (library spike).
//!
//! Increment 1: Spec 006 §19 propose → dispatch → report for `acp.fs.write` (S3)
//! with append-only fsynced ledger receipts.
//! Increment 2: same lifecycle for `codex.approval.exec_command` (S2 / Codex
//! `execCommandApproval` / `item/commandExecution/requestApproval` donor shape).
//!
//! Increment 3: process-loss / kill -9 *shape* harness — drop in-memory Core
//! after durable dispatch, reopen from receipts, reconcile open dispatches to
//! `EFFECT_OUTCOME_UNKNOWN` (library-level; OS `kill -9` of `zain-core` deferred).
//!
//! Explicit non-goals (later increments / other tasks):
//! - Protocol v2 wire kinds (C-02)
//! - Product rusqlite ledger (C-03)
//! - Full effect API surface (C-04)
//! - CoreBridge / Server spawn (C-06)
//! - Live ACP / Codex adapter wiring (C-08 / C-09)
//! - OS `kill -9` of the packaged `zain-core` binary (optional hardening)

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest as _, Sha256};

/// Seam class exercised by Increment 1 (R11 S3 / ACP `fs/write`).
pub const EFFECT_CLASS_ACP_FS_WRITE: &str = "acp.fs.write";

/// Seam class exercised by Increment 2 (R11 S2 / Codex exec approval).
///
/// Maps to donor handlers `execCommandApproval` /
/// `item/commandExecution/requestApproval` (productized later as C-09).
pub const EFFECT_CLASS_CODEX_APPROVAL_EXEC: &str = "codex.approval.exec_command";

/// Spike receipt file name under the spike data root.
pub const RECEIPTS_FILE: &str = "effect_receipts.jsonl";

/// Schema marker written into every receipt line (Inc1+Inc2 share format).
pub const SPIKE_RECEIPT_SCHEMA: &str = "c01-g3-inc1-v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayClass {
    /// Observable postcondition (e.g. file content digest) — ACP writes.
    Reconcilable,
    Safe,
    Never,
}

impl ReplayClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reconcilable => "RECONCILABLE",
            Self::Safe => "SAFE",
            Self::Never => "NEVER",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionKind {
    Allow,
    Deny,
}

impl DecisionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "ALLOW",
            Self::Deny => "DENY",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutcomeClass {
    ConfirmedApplied,
    ConfirmedNotApplied,
    EffectOutcomeUnknown,
    FailedWithoutEffectProven,
}

impl OutcomeClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ConfirmedApplied => "CONFIRMED_APPLIED",
            Self::ConfirmedNotApplied => "CONFIRMED_NOT_APPLIED",
            Self::EffectOutcomeUnknown => "EFFECT_OUTCOME_UNKNOWN",
            Self::FailedWithoutEffectProven => "FAILED_WITHOUT_EFFECT_PROVEN",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "CONFIRMED_APPLIED" => Some(Self::ConfirmedApplied),
            "CONFIRMED_NOT_APPLIED" => Some(Self::ConfirmedNotApplied),
            "EFFECT_OUTCOME_UNKNOWN" => Some(Self::EffectOutcomeUnknown),
            "FAILED_WITHOUT_EFFECT_PROVEN" => Some(Self::FailedWithoutEffectProven),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposeRequest {
    pub logical_operation_id: String,
    pub exact_target: String,
    pub input_digest: String,
    pub principal: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposeResult {
    pub logical_operation_id: String,
    pub decision: DecisionKind,
    pub grant_id: Option<String>,
    pub replay_class: ReplayClass,
    pub receipt_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchRequest {
    pub grant_id: String,
    pub execution_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchResult {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub replay_class: ReplayClass,
    pub receipt_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportRequest {
    pub dispatch_id: String,
    pub outcome: OutcomeClass,
    pub postcondition_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportResult {
    pub dispatch_id: String,
    pub outcome: OutcomeClass,
    pub receipt_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenDispatch {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub execution_identity: String,
    pub replay_class: ReplayClass,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpikeError {
    Io(String),
    EmptyField(&'static str),
    OperationInputConflict {
        logical_operation_id: String,
    },
    UnknownGrant {
        grant_id: String,
    },
    GrantNotAllow {
        grant_id: String,
    },
    AlreadyDispatched {
        grant_id: String,
    },
    UnknownDispatch {
        dispatch_id: String,
    },
    AlreadyReported {
        dispatch_id: String,
    },
    CorruptReceipt {
        detail: String,
    },
}

impl fmt::Display for SpikeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(detail) => write!(formatter, "io error: {detail}"),
            Self::EmptyField(field) => write!(formatter, "empty required field: {field}"),
            Self::OperationInputConflict {
                logical_operation_id,
            } => write!(
                formatter,
                "OPERATION_INPUT_CONFLICT for logical_operation_id={logical_operation_id}"
            ),
            Self::UnknownGrant { grant_id } => write!(formatter, "unknown grant_id={grant_id}"),
            Self::GrantNotAllow { grant_id } => {
                write!(formatter, "grant_id={grant_id} is not ALLOW")
            }
            Self::AlreadyDispatched { grant_id } => {
                write!(formatter, "grant_id={grant_id} already dispatched")
            }
            Self::UnknownDispatch { dispatch_id } => {
                write!(formatter, "unknown dispatch_id={dispatch_id}")
            }
            Self::AlreadyReported { dispatch_id } => {
                write!(formatter, "dispatch_id={dispatch_id} already reported")
            }
            Self::CorruptReceipt { detail } => write!(formatter, "corrupt receipt: {detail}"),
        }
    }
}

impl From<io::Error> for SpikeError {
    fn from(error: io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

#[derive(Debug, Clone)]
struct GrantRecord {
    grant_id: String,
    logical_operation_id: String,
    effect_class: String,
    exact_target: String,
    input_digest: String,
    principal: String,
    decision: DecisionKind,
    replay_class: ReplayClass,
    dispatched: bool,
}

#[derive(Debug, Clone)]
struct DispatchRecord {
    dispatch_id: String,
    grant_id: String,
    logical_operation_id: String,
    effect_class: String,
    exact_target: String,
    input_digest: String,
    execution_identity: String,
    replay_class: ReplayClass,
    reported: bool,
    outcome: Option<OutcomeClass>,
}

/// Append-only receipt core for the C-01 G3 library spike (Inc1 S3 + Inc2 S2).
///
/// Durability claim (honest, SEC-03-shaped for the spike): each mutating API
/// fsyncs the receipt line (and best-effort the parent directory) **before**
/// returning. This is not the product rusqlite FULL-sync ledger (C-03).
#[derive(Debug)]
pub struct EffectSpikeCore {
    root: PathBuf,
    receipts_path: PathBuf,
    next_seq: u64,
    grants_by_operation: std::collections::BTreeMap<String, GrantRecord>,
    grants_by_id: std::collections::BTreeMap<String, String>,
    dispatches_by_id: std::collections::BTreeMap<String, DispatchRecord>,
}

impl EffectSpikeCore {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, SpikeError> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        let receipts_path = root.join(RECEIPTS_FILE);
        let mut core = Self {
            root,
            receipts_path,
            next_seq: 1,
            grants_by_operation: std::collections::BTreeMap::new(),
            grants_by_id: std::collections::BTreeMap::new(),
            dispatches_by_id: std::collections::BTreeMap::new(),
        };
        if core.receipts_path.exists() {
            core.replay_receipts()?;
        }
        Ok(core)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn receipts_path(&self) -> &Path {
        &self.receipts_path
    }

    /// SHA-256 hex digest of ACP write payload bytes (input identity).
    pub fn digest_bytes(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        hex_lower(&digest)
    }

    pub fn propose_acp_fs_write(
        &mut self,
        request: ProposeRequest,
    ) -> Result<ProposeResult, SpikeError> {
        self.propose_effect(
            EFFECT_CLASS_ACP_FS_WRITE,
            ReplayClass::Reconcilable,
            DecisionKind::Allow,
            request,
        )
    }

    /// Core-mediated Codex exec approval (S2 spike).
    ///
    /// `exact_target` is the command / argv identity string from the donor
    /// approval request; `input_digest` covers that payload. Replay class is
    /// NEVER (shell side effects are not auto-retried — 17 §1).
    pub fn propose_codex_exec_approval(
        &mut self,
        request: ProposeRequest,
    ) -> Result<ProposeResult, SpikeError> {
        self.propose_codex_exec_decision(request, DecisionKind::Allow)
    }

    /// Core-mediated Codex exec approval decision (`ALLOW` or `DENY`) with fsynced receipt.
    pub fn propose_codex_exec_decision(
        &mut self,
        request: ProposeRequest,
        decision: DecisionKind,
    ) -> Result<ProposeResult, SpikeError> {
        self.propose_effect(
            EFFECT_CLASS_CODEX_APPROVAL_EXEC,
            ReplayClass::Never,
            decision,
            request,
        )
    }

    fn propose_effect(
        &mut self,
        effect_class: &str,
        replay_class: ReplayClass,
        decision: DecisionKind,
        request: ProposeRequest,
    ) -> Result<ProposeResult, SpikeError> {
        require_nonempty("logical_operation_id", &request.logical_operation_id)?;
        require_nonempty("exact_target", &request.exact_target)?;
        require_nonempty("input_digest", &request.input_digest)?;
        require_nonempty("principal", &request.principal)?;

        if let Some(existing) = self
            .grants_by_operation
            .get(&request.logical_operation_id)
        {
            if existing.effect_class != effect_class
                || existing.decision != decision
                || existing.input_digest != request.input_digest
                || existing.exact_target != request.exact_target
            {
                return Err(SpikeError::OperationInputConflict {
                    logical_operation_id: request.logical_operation_id,
                });
            }
            return Ok(ProposeResult {
                logical_operation_id: existing.logical_operation_id.clone(),
                decision: existing.decision,
                grant_id: (existing.decision == DecisionKind::Allow)
                    .then(|| existing.grant_id.clone()),
                replay_class: existing.replay_class,
                receipt_seq: 0,
            });
        }

        let seq = self.next_seq;
        let grant_id = match decision {
            DecisionKind::Allow => format!("grant-{seq}"),
            DecisionKind::Deny => format!("deny-{seq}"),
        };
        self.next_seq += 1;

        let record = GrantRecord {
            grant_id: grant_id.clone(),
            logical_operation_id: request.logical_operation_id.clone(),
            effect_class: effect_class.to_string(),
            exact_target: request.exact_target.clone(),
            input_digest: request.input_digest.clone(),
            principal: request.principal.clone(),
            decision,
            replay_class,
            dispatched: false,
        };

        self.append_receipt(seq, "effect.propose", |line| {
            write!(
                line,
                r#"{{"schema":"{SPIKE_RECEIPT_SCHEMA}","seq":{seq},"kind":"effect.propose","ts_ms":{},"effect_class":{},"logical_operation_id":{},"exact_target":{},"input_digest":{},"principal":{},"decision":"{}","grant_id":{},"replay_class":"{}"}}"#,
                now_unix_millis(),
                json_string(&record.effect_class),
                json_string(&record.logical_operation_id),
                json_string(&record.exact_target),
                json_string(&record.input_digest),
                json_string(&record.principal),
                record.decision.as_str(),
                json_string(&record.grant_id),
                record.replay_class.as_str(),
            )
        })?;

        self.grants_by_id
            .insert(grant_id.clone(), record.logical_operation_id.clone());
        self.grants_by_operation
            .insert(record.logical_operation_id.clone(), record);

        Ok(ProposeResult {
            logical_operation_id: request.logical_operation_id,
            decision,
            grant_id: (decision == DecisionKind::Allow).then_some(grant_id),
            replay_class,
            receipt_seq: seq,
        })
    }

    /// Records dispatch and fsyncs the receipt **before** returning.
    ///
    /// Callers must not release the effect (ACP write, Codex approval respond,
    /// etc.) until this returns successfully (SEC-03 spike shape).
    pub fn dispatch(&mut self, request: DispatchRequest) -> Result<DispatchResult, SpikeError> {
        require_nonempty("grant_id", &request.grant_id)?;
        require_nonempty("execution_identity", &request.execution_identity)?;

        let op_id = self
            .grants_by_id
            .get(&request.grant_id)
            .cloned()
            .ok_or_else(|| SpikeError::UnknownGrant {
                grant_id: request.grant_id.clone(),
            })?;
        let (
            grant_id,
            logical_operation_id,
            effect_class,
            exact_target,
            input_digest,
            replay_class,
        ) = {
            let grant = self.grants_by_operation.get(&op_id).ok_or_else(|| {
                SpikeError::UnknownGrant {
                    grant_id: request.grant_id.clone(),
                }
            })?;
            if grant.decision != DecisionKind::Allow {
                return Err(SpikeError::GrantNotAllow {
                    grant_id: request.grant_id,
                });
            }
            if grant.dispatched {
                return Err(SpikeError::AlreadyDispatched {
                    grant_id: request.grant_id,
                });
            }
            (
                grant.grant_id.clone(),
                grant.logical_operation_id.clone(),
                grant.effect_class.clone(),
                grant.exact_target.clone(),
                grant.input_digest.clone(),
                grant.replay_class,
            )
        };

        let dispatch_id = format!("dispatch-{}", self.next_seq);
        let seq = self.next_seq;
        self.next_seq += 1;

        let dispatch = DispatchRecord {
            dispatch_id: dispatch_id.clone(),
            grant_id: grant_id.clone(),
            logical_operation_id: logical_operation_id.clone(),
            effect_class: effect_class.clone(),
            exact_target: exact_target.clone(),
            input_digest: input_digest.clone(),
            execution_identity: request.execution_identity.clone(),
            replay_class,
            reported: false,
            outcome: None,
        };

        self.append_receipt(seq, "effect.dispatch", |line| {
            write!(
                line,
                r#"{{"schema":"{SPIKE_RECEIPT_SCHEMA}","seq":{seq},"kind":"effect.dispatch","ts_ms":{},"effect_class":{},"dispatch_id":{},"grant_id":{},"logical_operation_id":{},"exact_target":{},"input_digest":{},"execution_identity":{},"replay_class":"{}"}}"#,
                now_unix_millis(),
                json_string(&dispatch.effect_class),
                json_string(&dispatch.dispatch_id),
                json_string(&dispatch.grant_id),
                json_string(&dispatch.logical_operation_id),
                json_string(&dispatch.exact_target),
                json_string(&dispatch.input_digest),
                json_string(&dispatch.execution_identity),
                dispatch.replay_class.as_str(),
            )
        })?;

        if let Some(grant) = self.grants_by_operation.get_mut(&op_id) {
            grant.dispatched = true;
        }
        let result = DispatchResult {
            dispatch_id: dispatch.dispatch_id.clone(),
            grant_id: dispatch.grant_id.clone(),
            logical_operation_id: dispatch.logical_operation_id.clone(),
            replay_class: dispatch.replay_class,
            receipt_seq: seq,
        };
        self.dispatches_by_id
            .insert(dispatch.dispatch_id.clone(), dispatch);
        Ok(result)
    }

    pub fn report(&mut self, request: ReportRequest) -> Result<ReportResult, SpikeError> {
        require_nonempty("dispatch_id", &request.dispatch_id)?;
        let (dispatch_id, logical_operation_id, effect_class) = {
            let dispatch = self.dispatches_by_id.get(&request.dispatch_id).ok_or_else(
                || SpikeError::UnknownDispatch {
                    dispatch_id: request.dispatch_id.clone(),
                },
            )?;
            if dispatch.reported {
                return Err(SpikeError::AlreadyReported {
                    dispatch_id: request.dispatch_id,
                });
            }
            (
                dispatch.dispatch_id.clone(),
                dispatch.logical_operation_id.clone(),
                dispatch.effect_class.clone(),
            )
        };

        let seq = self.next_seq;
        self.next_seq += 1;
        let postcondition = request
            .postcondition_digest
            .as_deref()
            .map(json_string)
            .unwrap_or_else(|| "null".to_string());

        self.append_receipt(seq, "effect.report", |line| {
            write!(
                line,
                r#"{{"schema":"{SPIKE_RECEIPT_SCHEMA}","seq":{seq},"kind":"effect.report","ts_ms":{},"effect_class":{},"dispatch_id":{},"logical_operation_id":{},"outcome":"{}","postcondition_digest":{}}}"#,
                now_unix_millis(),
                json_string(&effect_class),
                json_string(&dispatch_id),
                json_string(&logical_operation_id),
                request.outcome.as_str(),
                postcondition,
            )
        })?;

        if let Some(dispatch) = self.dispatches_by_id.get_mut(&request.dispatch_id) {
            dispatch.reported = true;
            dispatch.outcome = Some(request.outcome);
        }
        Ok(ReportResult {
            dispatch_id: request.dispatch_id,
            outcome: request.outcome,
            receipt_seq: seq,
        })
    }

    /// Dispatches that have a durable dispatch receipt but no report yet.
    pub fn open_dispatches(&self) -> Vec<OpenDispatch> {
        self.dispatches_by_id
            .values()
            .filter(|dispatch| !dispatch.reported)
            .map(|dispatch| OpenDispatch {
                dispatch_id: dispatch.dispatch_id.clone(),
                grant_id: dispatch.grant_id.clone(),
                logical_operation_id: dispatch.logical_operation_id.clone(),
                effect_class: dispatch.effect_class.clone(),
                exact_target: dispatch.exact_target.clone(),
                input_digest: dispatch.input_digest.clone(),
                execution_identity: dispatch.execution_identity.clone(),
                replay_class: dispatch.replay_class,
            })
            .collect()
    }

    /// Marks an open dispatch as [`OutcomeClass::EffectOutcomeUnknown`].
    ///
    /// Models the post-crash recovery conclusion after a gap between dispatch
    /// and report (Inc3 process-loss harness). RECONCILABLE / NEVER open
    /// dispatches become UNKNOWN; they are never auto-continued.
    pub fn mark_open_unknown(
        &mut self,
        dispatch_id: &str,
    ) -> Result<ReportResult, SpikeError> {
        let open = self
            .open_dispatches()
            .into_iter()
            .find(|entry| entry.dispatch_id == dispatch_id)
            .ok_or_else(|| SpikeError::UnknownDispatch {
                dispatch_id: dispatch_id.to_string(),
            })?;
        let _ = open;
        self.report(ReportRequest {
            dispatch_id: dispatch_id.to_string(),
            outcome: OutcomeClass::EffectOutcomeUnknown,
            postcondition_digest: None,
        })
    }

    /// Library-level kill -9 / process-loss reconcile (C-01 Increment 3).
    ///
    /// After a durable `effect.dispatch` and before `effect.report`, loss of
    /// the in-memory Core (process death) leaves open dispatches on disk.
    /// Reopening and calling this marks **every** open dispatch
    /// [`OutcomeClass::EffectOutcomeUnknown`] — never auto-continue, never
    /// invent CONFIRMED_*. Returns one report result per previously-open
    /// dispatch (stable order by `dispatch_id`).
    ///
    /// This is the G3 acceptance *shape* without OS `kill -9` of `zain-core`.
    pub fn reconcile_after_process_loss(&mut self) -> Result<Vec<ReportResult>, SpikeError> {
        let mut open = self.open_dispatches();
        open.sort_by(|left, right| left.dispatch_id.cmp(&right.dispatch_id));
        let mut results = Vec::with_capacity(open.len());
        for entry in open {
            results.push(self.mark_open_unknown(&entry.dispatch_id)?);
        }
        Ok(results)
    }

    fn append_receipt(
        &self,
        _seq: u64,
        _kind: &str,
        write_line: impl FnOnce(&mut Vec<u8>) -> io::Result<()>,
    ) -> Result<(), SpikeError> {
        let mut line = Vec::with_capacity(512);
        write_line(&mut line)?;
        line.push(b'\n');

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.receipts_path)?;
        file.write_all(&line)?;
        file.flush()?;
        file.sync_all()?;
        // Best-effort directory durability (same honesty as evidence_store).
        if let Ok(handle) = File::open(&self.root) {
            let _ = handle.sync_all();
        }
        Ok(())
    }

    fn replay_receipts(&mut self) -> Result<(), SpikeError> {
        let bytes = fs::read(&self.receipts_path)?;
        let text = String::from_utf8(bytes).map_err(|error| SpikeError::CorruptReceipt {
            detail: error.to_string(),
        })?;
        for (index, line) in text.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            self.apply_receipt_line(line).map_err(|error| match error {
                SpikeError::CorruptReceipt { detail } => SpikeError::CorruptReceipt {
                    detail: format!("line {}: {detail}", index + 1),
                },
                other => other,
            })?;
        }
        Ok(())
    }

    fn apply_receipt_line(&mut self, line: &str) -> Result<(), SpikeError> {
        let kind = json_field(line, "kind").ok_or_else(|| SpikeError::CorruptReceipt {
            detail: "missing kind".into(),
        })?;
        let seq = json_field(line, "seq")
            .and_then(|raw| raw.parse::<u64>().ok())
            .ok_or_else(|| SpikeError::CorruptReceipt {
                detail: "missing seq".into(),
            })?;
        if seq >= self.next_seq {
            self.next_seq = seq + 1;
        }

        match kind.as_str() {
            "effect.propose" => {
                let grant_id = required_field(line, "grant_id")?;
                let logical_operation_id = required_field(line, "logical_operation_id")?;
                let effect_class = required_field(line, "effect_class")?;
                let exact_target = required_field(line, "exact_target")?;
                let input_digest = required_field(line, "input_digest")?;
                let principal = required_field(line, "principal")?;
                let decision = match required_field(line, "decision")?.as_str() {
                    "ALLOW" => DecisionKind::Allow,
                    "DENY" => DecisionKind::Deny,
                    other => {
                        return Err(SpikeError::CorruptReceipt {
                            detail: format!("unknown decision {other}"),
                        });
                    }
                };
                let replay_class = parse_replay_class(&required_field(line, "replay_class")?)?;
                let record = GrantRecord {
                    grant_id: grant_id.clone(),
                    logical_operation_id: logical_operation_id.clone(),
                    effect_class,
                    exact_target,
                    input_digest,
                    principal,
                    decision,
                    replay_class,
                    dispatched: false,
                };
                self.grants_by_id
                    .insert(grant_id, logical_operation_id.clone());
                self.grants_by_operation.insert(logical_operation_id, record);
            }
            "effect.dispatch" => {
                let dispatch_id = required_field(line, "dispatch_id")?;
                let grant_id = required_field(line, "grant_id")?;
                let logical_operation_id = required_field(line, "logical_operation_id")?;
                let effect_class = required_field(line, "effect_class")?;
                let exact_target = required_field(line, "exact_target")?;
                let input_digest = required_field(line, "input_digest")?;
                let execution_identity = required_field(line, "execution_identity")?;
                let replay_class = parse_replay_class(&required_field(line, "replay_class")?)?;
                let grant = self
                    .grants_by_operation
                    .get_mut(&logical_operation_id)
                    .ok_or_else(|| SpikeError::CorruptReceipt {
                        detail: format!(
                            "dispatch {dispatch_id} references unknown operation {logical_operation_id}"
                        ),
                    })?;
                if grant.grant_id != grant_id {
                    return Err(SpikeError::CorruptReceipt {
                        detail: format!(
                            "dispatch {dispatch_id} grant_id {grant_id} mismatches {0}",
                            grant.grant_id
                        ),
                    });
                }
                if grant.decision != DecisionKind::Allow {
                    return Err(SpikeError::CorruptReceipt {
                        detail: format!(
                            "dispatch {dispatch_id} references non-ALLOW grant {grant_id}"
                        ),
                    });
                }
                grant.dispatched = true;
                self.dispatches_by_id.insert(
                    dispatch_id.clone(),
                    DispatchRecord {
                        dispatch_id,
                        grant_id,
                        logical_operation_id,
                        effect_class,
                        exact_target,
                        input_digest,
                        execution_identity,
                        replay_class,
                        reported: false,
                        outcome: None,
                    },
                );
            }
            "effect.report" => {
                let dispatch_id = required_field(line, "dispatch_id")?;
                let outcome = OutcomeClass::parse(&required_field(line, "outcome")?)
                    .ok_or_else(|| SpikeError::CorruptReceipt {
                        detail: "unknown outcome".into(),
                    })?;
                let dispatch = self.dispatches_by_id.get_mut(&dispatch_id).ok_or_else(|| {
                    SpikeError::CorruptReceipt {
                        detail: format!("report for unknown dispatch_id={dispatch_id}"),
                    }
                })?;
                dispatch.reported = true;
                dispatch.outcome = Some(outcome);
            }
            other => {
                return Err(SpikeError::CorruptReceipt {
                    detail: format!("unknown kind {other}"),
                });
            }
        }
        Ok(())
    }
}

fn parse_replay_class(raw: &str) -> Result<ReplayClass, SpikeError> {
    match raw {
        "RECONCILABLE" => Ok(ReplayClass::Reconcilable),
        "SAFE" => Ok(ReplayClass::Safe),
        "NEVER" => Ok(ReplayClass::Never),
        other => Err(SpikeError::CorruptReceipt {
            detail: format!("unknown replay_class {other}"),
        }),
    }
}

fn require_nonempty(field: &'static str, value: &str) -> Result<(), SpikeError> {
    if value.is_empty() {
        Err(SpikeError::EmptyField(field))
    } else {
        Ok(())
    }
}

fn required_field(line: &str, field: &str) -> Result<String, SpikeError> {
    json_field(line, field).ok_or_else(|| SpikeError::CorruptReceipt {
        detail: format!("missing field {field}"),
    })
}

fn json_field(line: &str, field: &str) -> Option<String> {
    let key = format!("\"{field}\":");
    let start = line.find(&key)? + key.len();
    let rest = line[start..].trim_start();
    if rest.starts_with('"') {
        let bytes = rest.as_bytes();
        let mut out = String::new();
        let mut i = 1;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' if i + 1 < bytes.len() => {
                    match bytes[i + 1] {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'n' => out.push('\n'),
                        b't' => out.push('\t'),
                        other => out.push(other as char),
                    }
                    i += 2;
                }
                b'"' => return Some(out),
                ch => {
                    out.push(ch as char);
                    i += 1;
                }
            }
        }
        None
    } else if rest.starts_with("null") {
        None
    } else {
        let end = rest.find([',', '}']).unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod unit_tests {
    use super::{OutcomeClass, json_field, json_string};

    #[test]
    fn json_string_escapes_quotes() {
        assert_eq!(json_string(r#"a"b"#), r#""a\"b""#);
    }

    #[test]
    fn json_field_reads_string_and_number() {
        let line = r#"{"seq":3,"kind":"effect.report","outcome":"EFFECT_OUTCOME_UNKNOWN"}"#;
        assert_eq!(json_field(line, "seq").as_deref(), Some("3"));
        assert_eq!(
            json_field(line, "outcome").as_deref(),
            Some(OutcomeClass::EffectOutcomeUnknown.as_str())
        );
    }
}
