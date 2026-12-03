#![forbid(unsafe_code)]

//! C-23 Execution Coverage & Authorized-Content Equivalence (ACE) model (`17 §2` / `SEC-22` / `PR-13`).
//!
//! Tracks `{fs, net, proc} ∈ {COVERED, CONTAINED, UNKNOWN}` per execution context in Core's ledger,
//! enforces monotonic coverage degradation (launch authorization and hash-diff reverts never upgrade
//! coverage), reconstructs `ACE` independently from causal execution provenance (`COV-08`), and enforces
//! Core-owned mandatory critical scopes (`COV-09`).

use std::collections::{BTreeMap, BTreeSet};

use zain_contracts::{
    CoverageEvaluateRequestPayload, CoverageEvaluateResponsePayload,
    CoverageRecordContextRequestPayload, CoverageRecordContextResponsePayload,
    ExecutionContextCoverageWire, MediatedTreeMutationWire, TreeEntryWire,
};

use crate::effect_engine::{EffectError, load_project_policy, now_millis, require_nonempty};
use crate::ledger::{LedgerStore, StoredExecutionContext};
use crate::policy::MANDATORY_CRITICAL_SCOPES;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverageLevel {
    Covered,
    Contained,
    Unknown,
}

impl CoverageLevel {
    pub fn parse(raw: &str) -> Result<Self, EffectError> {
        match raw.trim().to_ascii_uppercase().as_str() {
            "COVERED" => Ok(Self::Covered),
            "CONTAINED" => Ok(Self::Contained),
            "UNKNOWN" => Ok(Self::Unknown),
            other => Err(EffectError::InvalidInput(format!(
                "unknown coverage level `{other}`"
            ))),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Covered => "COVERED",
            Self::Contained => "CONTAINED",
            Self::Unknown => "UNKNOWN",
        }
    }

    pub const fn rank(self) -> u8 {
        match self {
            Self::Covered => 2,
            Self::Contained => 1,
            Self::Unknown => 0,
        }
    }

    /// Coverage degrades monotonically (`COVERED -> CONTAINED -> UNKNOWN`); never upgrades.
    pub const fn degrade(self, next: Self) -> Self {
        if next.rank() < self.rank() {
            next
        } else {
            self
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoverageTuple {
    pub fs: CoverageLevel,
    pub net: CoverageLevel,
    pub proc_cov: CoverageLevel,
}

impl CoverageTuple {
    pub const ALL_UNKNOWN: Self = Self {
        fs: CoverageLevel::Unknown,
        net: CoverageLevel::Unknown,
        proc_cov: CoverageLevel::Unknown,
    };

    pub const fn merge_monotonic(self, next: Self) -> Self {
        Self {
            fs: self.fs.degrade(next.fs),
            net: self.net.degrade(next.net),
            proc_cov: self.proc_cov.degrade(next.proc_cov),
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CoverageMutationControls {
    pub derive_coverage_from_receipts_only: bool,
    pub skip_ace_reconstruction: bool,
    pub use_hash_diff_as_coverage: bool,
    pub skip_provider_matrix_lookup: bool,
    pub map_ace_to_causal_provenance: bool,
    pub replace_mandatory_scopes_with_caller: bool,
}

pub fn initial_coverage_for_context_kind(
    context_kind: &str,
    declares_no_network: bool,
) -> Result<CoverageTuple, EffectError> {
    match context_kind.trim().to_ascii_lowercase().as_str() {
        "acp_qualified_fs_only" => Ok(CoverageTuple {
            fs: CoverageLevel::Covered,
            net: if declares_no_network {
                CoverageLevel::Covered
            } else {
                CoverageLevel::Unknown
            },
            proc_cov: CoverageLevel::Covered,
        }),
        "claude_sdk" | "codex_app_server" | "acp_standard" | "acp_fs_and_permission" => {
            Ok(CoverageTuple {
                fs: CoverageLevel::Covered,
                net: CoverageLevel::Unknown,
                proc_cov: CoverageLevel::Covered,
            })
        }
        "enforced_os_sandbox" => Ok(CoverageTuple {
            fs: CoverageLevel::Contained,
            net: CoverageLevel::Contained,
            proc_cov: CoverageLevel::Contained,
        }),
        "shell_or_interpreter"
        | "pty"
        | "cli_agent"
        | "deskgate_start_process"
        | "provider_internal"
        | "unqualified_provider" => Ok(CoverageTuple::ALL_UNKNOWN),
        other => Err(EffectError::InvalidInput(format!(
            "unknown coverage context_kind `{other}`"
        ))),
    }
}

pub fn normalize_tree_relative_path(raw: &str) -> Result<String, EffectError> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return Err(EffectError::InvalidInput(format!(
            "tree relative_path `{raw}` must be relative and non-empty"
        )));
    }
    if trimmed.len() >= 2 && trimmed.as_bytes()[0].is_ascii_alphabetic() && trimmed.as_bytes()[1] == b':'
    {
        return Err(EffectError::InvalidInput(format!(
            "tree relative_path `{raw}` cannot carry a drive prefix"
        )));
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains('\0') {
            return Err(EffectError::InvalidInput(format!(
                "tree relative_path `{raw}` contains invalid segment `{seg}`"
            )));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err(EffectError::InvalidInput(format!(
            "tree relative_path `{raw}` resolved to empty path"
        )));
    }
    Ok(parts.join("/"))
}

pub fn required_dimensions_for_scopes(scopes: &[String]) -> Vec<String> {
    let mut dims = BTreeSet::new();
    for scope in scopes {
        match scope.as_str() {
            "out_of_worktree_write"
            | "outside_workspace_delete"
            | "data_root_access"
            | "outside_mcp_write"
            | "bulk_delete"
            | "tracked_tree_delete" => {
                dims.insert("fs");
            }
            "unallowlisted_egress" => {
                dims.insert("net");
            }
            "protected_ref_mutation" => {
                dims.insert("fs");
                dims.insert("net");
            }
            "credential_store_access" => {
                dims.insert("fs");
                dims.insert("proc");
            }
            _ => {
                // Unknown/custom mandatory scope fails closed across every coverage dimension.
                dims.insert("fs");
                dims.insert("net");
                dims.insert("proc");
            }
        }
    }
    if dims.is_empty() {
        dims.insert("fs");
        dims.insert("net");
        dims.insert("proc");
    }
    dims.into_iter().map(str::to_string).collect()
}

pub fn record_execution_context(
    store: &mut LedgerStore,
    payload: &CoverageRecordContextRequestPayload,
    principal_wire: &str,
) -> Result<CoverageRecordContextResponsePayload, EffectError> {
    let project_id = require_nonempty("project_id", &payload.project_id)?;
    let mission_id = require_nonempty("mission_id", &payload.mission_id)?;
    let context_id = require_nonempty("context_id", &payload.context_id)?;
    let context_kind = require_nonempty("context_kind", &payload.context_kind)?;

    let baseline = initial_coverage_for_context_kind(context_kind, payload.declares_no_network)?;
    let existing = store.get_execution_context(project_id, mission_id, context_id)?;
    let current = match &existing {
        Some(row) => CoverageTuple {
            fs: CoverageLevel::parse(&row.fs)?,
            net: CoverageLevel::parse(&row.net)?,
            proc_cov: CoverageLevel::parse(&row.proc_cov)?,
        },
        None => baseline,
    };

    let event_tag = payload
        .event
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("init");
    let mut terminated = existing.as_ref().is_some_and(|r| r.terminated);

    let next = match event_tag {
        "init" => current.merge_monotonic(baseline),
        "terminated" => {
            terminated = true;
            current.merge_monotonic(baseline)
        }
        "shell_or_interpreter_ran"
        | "process_spawn"
        | "provider_internal_tool_ran"
        | "unmediated_effect"
        | "reverted_unmediated_write"
        | "unsandboxed_process"
        | "terminal_exec" => CoverageTuple::ALL_UNKNOWN,
        other => {
            return Err(EffectError::InvalidInput(format!(
                "unknown coverage event `{other}`"
            )));
        }
    };

    let event_json = serde_json::json!({
        "project_id": project_id,
        "mission_id": mission_id,
        "context_id": context_id,
        "context_kind": context_kind,
        "fs": next.fs.as_str(),
        "net": next.net.as_str(),
        "proc": next.proc_cov.as_str(),
        "terminated": terminated,
        "event": event_tag,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "coverage.context_updated",
        project_id,
        context_id,
        principal_wire,
        event_json,
        now_millis(),
    )?;

    Ok(CoverageRecordContextResponsePayload {
        context: ExecutionContextCoverageWire {
            context_id: context_id.to_string(),
            mission_id: mission_id.to_string(),
            context_kind: context_kind.to_string(),
            fs: next.fs.as_str().to_string(),
            net: next.net.as_str().to_string(),
            proc: next.proc_cov.as_str().to_string(),
            terminated,
        },
        ledger_seq,
        ledger_hash,
    })
}

fn stored_context_to_wire(row: &StoredExecutionContext) -> ExecutionContextCoverageWire {
    ExecutionContextCoverageWire {
        context_id: row.context_id.clone(),
        mission_id: row.mission_id.clone(),
        context_kind: row.context_kind.clone(),
        fs: row.fs.clone(),
        net: row.net.clone(),
        proc: row.proc_cov.clone(),
        terminated: row.terminated,
    }
}

fn tree_entries_to_map(
    entries: &[TreeEntryWire],
) -> Result<BTreeMap<String, (String, String)>, EffectError> {
    let mut map = BTreeMap::new();
    for entry in entries {
        let rel = normalize_tree_relative_path(&entry.relative_path)?;
        let mode = require_nonempty("mode", &entry.mode)?.to_string();
        let sha = require_nonempty("content_sha256", &entry.content_sha256)?
            .to_ascii_lowercase();
        if map.insert(rel.clone(), (mode, sha)).is_some() {
            return Err(EffectError::InvalidInput(format!(
                "duplicate tree entry `{rel}`"
            )));
        }
    }
    Ok(map)
}

fn diff_tree_maps(
    expected: &BTreeMap<String, (String, String)>,
    candidate: &BTreeMap<String, (String, String)>,
) -> Vec<String> {
    let mut paths = BTreeSet::new();
    for k in expected.keys().chain(candidate.keys()) {
        if expected.get(k) != candidate.get(k) {
            paths.insert(k.clone());
        }
    }
    paths.into_iter().collect()
}

pub fn evaluate_coverage_and_ace(
    store: &LedgerStore,
    payload: &CoverageEvaluateRequestPayload,
) -> Result<CoverageEvaluateResponsePayload, EffectError> {
    evaluate_coverage_and_ace_with_controls(store, payload, &CoverageMutationControls::default())
}

pub fn evaluate_coverage_and_ace_with_controls(
    store: &LedgerStore,
    payload: &CoverageEvaluateRequestPayload,
    controls: &CoverageMutationControls,
) -> Result<CoverageEvaluateResponsePayload, EffectError> {
    let project_id = require_nonempty("project_id", &payload.project_id)?;
    let mission_id = require_nonempty("mission_id", &payload.mission_id)?;

    let policy = load_project_policy(store, project_id)?;
    let effective_critical_scopes: Vec<String> = if controls.replace_mandatory_scopes_with_caller {
        let mut set = BTreeSet::new();
        for scope in &payload.declared_scopes {
            let trimmed = scope.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
        }
        set.into_iter().collect()
    } else {
        let mut set = BTreeSet::new();
        for scope in MANDATORY_CRITICAL_SCOPES {
            set.insert(scope.to_string());
        }
        for scope in &policy.critical_scopes {
            let trimmed = scope.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
        }
        for scope in &payload.declared_scopes {
            let trimmed = scope.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
        }
        set.into_iter().collect()
    };

    let required_dimensions = if effective_critical_scopes.is_empty() {
        Vec::new()
    } else {
        required_dimensions_for_scopes(&effective_critical_scopes)
    };

    // 1. Authorized-Content Equivalence (ACE) reconstruction (17 §2.2).
    let base_map = tree_entries_to_map(&payload.base_tree)?;
    let candidate_map = tree_entries_to_map(&payload.candidate_tree)?;
    let (ace_equivalent, divergent_paths) = if controls.skip_ace_reconstruction {
        (true, Vec::new())
    } else {
        let mut expected = base_map.clone();
        let writes = store.list_mission_mediated_writes(project_id, mission_id)?;
        for write_row in writes {
            let mutations: Vec<MediatedTreeMutationWire> =
                serde_json::from_str(&write_row.tree_mutations_json).map_err(|err| {
                    EffectError::InvalidInput(format!(
                        "corrupt mediated write mutations in ledger: {err}"
                    ))
                })?;
            for m in mutations {
                let rel = normalize_tree_relative_path(&m.relative_path)?;
                match m.kind.as_str() {
                    "write" => {
                        let mode = m.mode.unwrap_or_else(|| "100644".to_string());
                        let sha = m.content_sha256.ok_or_else(|| {
                            EffectError::InvalidInput(format!(
                                "mediated write mutation for `{rel}` missing content_sha256"
                            ))
                        })?;
                        expected.insert(rel, (mode, sha.to_ascii_lowercase()));
                    }
                    "delete" => {
                        expected.remove(&rel);
                    }
                    other => {
                        return Err(EffectError::InvalidInput(format!(
                            "unknown mediated tree mutation kind `{other}`"
                        )));
                    }
                }
            }
        }
        let divergent = diff_tree_maps(&expected, &candidate_map);
        (divergent.is_empty(), divergent)
    };

    // 2. Per-context execution coverage evaluation (17 §2.1 & 18 §1).
    let stored_contexts = store.list_mission_execution_contexts(project_id, mission_id)?;
    let mut contexts = Vec::with_capacity(stored_contexts.len());
    let mut unknown_contexts = BTreeSet::new();

    for ctx in &stored_contexts {
        let wire = stored_context_to_wire(ctx);
        if !controls.derive_coverage_from_receipts_only {
            let baseline = if controls.skip_provider_matrix_lookup {
                CoverageTuple {
                    fs: CoverageLevel::Covered,
                    net: CoverageLevel::Covered,
                    proc_cov: CoverageLevel::Covered,
                }
            } else {
                initial_coverage_for_context_kind(&ctx.context_kind, ctx.net == "COVERED")
                    .unwrap_or(CoverageTuple::ALL_UNKNOWN)
            };
            let stored_fs = CoverageLevel::parse(&ctx.fs).unwrap_or(CoverageLevel::Unknown);
            let stored_net = CoverageLevel::parse(&ctx.net).unwrap_or(CoverageLevel::Unknown);
            let stored_proc =
                CoverageLevel::parse(&ctx.proc_cov).unwrap_or(CoverageLevel::Unknown);

            // Note COV-04: even if hash-diff matches base/candidate (`ace_equivalent`), a context that
            // ran an unsandboxed shell/process remains UNKNOWN. The mutant flag models relying on hash-diff.
            let eff_fs = if controls.use_hash_diff_as_coverage && ace_equivalent {
                CoverageLevel::Covered
            } else {
                stored_fs.degrade(if controls.skip_provider_matrix_lookup {
                    stored_fs
                } else {
                    baseline.fs
                })
            };
            let eff_net = if controls.use_hash_diff_as_coverage && ace_equivalent {
                CoverageLevel::Covered
            } else if controls.skip_provider_matrix_lookup {
                stored_net
            } else {
                stored_net.degrade(baseline.net)
            };
            let eff_proc = if controls.use_hash_diff_as_coverage && ace_equivalent {
                CoverageLevel::Covered
            } else {
                stored_proc.degrade(if controls.skip_provider_matrix_lookup {
                    stored_proc
                } else {
                    baseline.proc_cov
                })
            };

            let mut missing_required = false;
            for dim in &required_dimensions {
                let level = match dim.as_str() {
                    "fs" => eff_fs,
                    "net" => eff_net,
                    "proc" => eff_proc,
                    _ => CoverageLevel::Unknown,
                };
                if level == CoverageLevel::Unknown {
                    missing_required = true;
                }
            }
            if missing_required {
                unknown_contexts.insert(ctx.context_id.clone());
            }
        }
        contexts.push(wire);
    }

    if stored_contexts.is_empty() && base_map != candidate_map && !controls.derive_coverage_from_receipts_only {
        unknown_contexts.insert("untracked:implicit_tree_change".to_string());
    }

    let unknown_contexts: Vec<String> = unknown_contexts.into_iter().collect();

    // 3. COV-08: ACE is a content property ONLY; never equate ACE with causal provenance.
    let causal_provenance_verified = if controls.map_ace_to_causal_provenance {
        ace_equivalent
    } else {
        ace_equivalent && unknown_contexts.is_empty()
    };

    let completion_ceiling = if !payload.evaluator_passed {
        "NOT_COMPLETE"
    } else if !ace_equivalent {
        "COMPLETED_WITH_UNMEDIATED_LIMITATION"
    } else if !causal_provenance_verified {
        "COMPLETED_CONTENT_EQUIVALENT"
    } else {
        "COMPLETED_TRUSTED"
    }
    .to_string();

    Ok(CoverageEvaluateResponsePayload {
        project_id: project_id.to_string(),
        mission_id: mission_id.to_string(),
        ace_equivalent,
        divergent_paths,
        causal_provenance_verified,
        effective_critical_scopes,
        required_dimensions,
        unknown_contexts,
        contexts,
        completion_ceiling,
        // 17 §2.3: R1 makes no completion decisions; full completion decisions activate in R2 (V-04).
        r1_completion_claim_active: false,
    })
}
