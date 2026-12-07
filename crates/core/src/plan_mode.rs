#![forbid(unsafe_code)]

//! L-02 (`PL-02`) & L-03 (`PL-03`) Core-enforced `PLAN_READONLY` profile and session ledger
//! (`specs/008-wepld-v3-unified-replan/research/R16_AIHERO_SKILLS_PLAN_MODE.md` §4.6 / §7.1).

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zain_contracts::{
    FencingEpoch, PlanSessionCloseRequestPayload, PlanSessionGetRequestPayload,
    PlanSessionInvalidateRequestPayload, PlanSessionOpenRequestPayload, PlanSessionResponsePayload,
    PlanSessionWire,
};

use crate::effect_engine::{EffectError, validate_no_raw_secrets};
use crate::ledger::{LedgerStore, StoredPlanSession};
use crate::policy::PolicyDecision;

static PLAN_SESSION_NONCE: AtomicU64 = AtomicU64::new(1);

/// Test-only mutation controls (`L-02` / `L-03` negative tests). Zero production callers modify `STRICT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanReadonlyMutationControls {
    pub skip_plan_readonly_floor: bool,
    pub skip_plan_lock_guard: bool,
    pub skip_plan_path_scope_guard: bool,
    pub skip_symlink_check: bool,
}

impl PlanReadonlyMutationControls {
    pub const STRICT: Self = Self {
        skip_plan_readonly_floor: false,
        skip_plan_lock_guard: false,
        skip_plan_path_scope_guard: false,
        skip_symlink_check: false,
    };
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn require_nonempty_trimmed<'a>(name: &str, value: &'a str) -> Result<&'a str, EffectError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(EffectError::InvalidInput(format!(
            "{name} must not be empty"
        )));
    }
    Ok(trimmed)
}

fn stored_to_wire(stored: StoredPlanSession) -> PlanSessionWire {
    let violated_paths: Vec<String> =
        serde_json::from_str(&stored.violated_paths_json).unwrap_or_default();
    PlanSessionWire {
        session_id: stored.session_id,
        project_id: stored.project_id,
        thread_id: stored.thread_id,
        workspace_root: stored.workspace_root,
        plan_path: stored.plan_path,
        base_commit: stored.base_commit,
        state: stored.state,
        coverage_status: stored.coverage_status,
        fencing_epoch: stored.fencing_epoch,
        violation_reason: stored.violation_reason,
        violated_paths,
        ledger_seq: stored.updated_seq,
        ledger_hash: stored.ledger_hash,
    }
}

fn has_windows_drive_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_short_8_3_component(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    if let Some(idx) = stem.rfind('~') {
        let suffix = &stem[idx + 1..];
        return !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// Rejects ADS (`:`), NULs, trailing dots/spaces, and 8.3 short-name segments (`N5`).
fn validate_clean_path_syntax(raw: &str) -> Result<(), String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("path is empty or contains NUL byte".to_string());
    }
    let after_drive = if has_windows_drive_prefix(raw) {
        &raw[2..]
    } else {
        raw
    };
    if after_drive.contains(':') {
        return Err(format!(
            "alternate data stream / colon syntax forbidden in PLAN_READONLY path `{raw}`"
        ));
    }
    for segment in after_drive.split(['/', '\\']) {
        if segment.is_empty() || segment == "." || segment == ".." {
            continue;
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(format!(
                "trailing dot or whitespace segment `{segment}` forbidden in `{raw}`"
            ));
        }
        if is_short_8_3_component(segment) {
            return Err(format!(
                "8.3 short path segment `{segment}` forbidden in `{raw}`"
            ));
        }
    }
    Ok(())
}

fn resolve_against_workspace(workspace_root: &str, raw_target: &str) -> PathBuf {
    let p = Path::new(raw_target);
    if p.is_absolute() || has_windows_drive_prefix(raw_target) {
        p.to_path_buf()
    } else {
        Path::new(workspace_root).join(raw_target)
    }
}

fn lexical_normalize_parts(path: &Path) -> Result<(Option<String>, Vec<String>), String> {
    let mut prefix: Option<String> = None;
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                prefix = Some(p.as_os_str().to_string_lossy().to_string());
            }
            Component::RootDir => {}
            Component::CurDir => {}
            Component::ParentDir => {
                if parts.pop().is_none() {
                    return Err("path escapes root via parent traversal".to_string());
                }
            }
            Component::Normal(s) => {
                parts.push(s.to_string_lossy().to_string());
            }
        }
    }
    Ok((prefix, parts))
}

fn eq_component(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn is_path_within(candidate: &Path, root: &Path, require_strict_child: bool) -> bool {
    let Ok((cand_prefix, cand_parts)) = lexical_normalize_parts(candidate) else {
        return false;
    };
    let Ok((root_prefix, root_parts)) = lexical_normalize_parts(root) else {
        return false;
    };
    match (&cand_prefix, &root_prefix) {
        (Some(a), Some(b)) if !eq_component(a, b) => return false,
        (None, Some(_)) | (Some(_), None) => return false,
        _ => {}
    }
    if require_strict_child {
        if cand_parts.len() <= root_parts.len() {
            return false;
        }
    } else if cand_parts.len() < root_parts.len() {
        return false;
    }
    root_parts
        .iter()
        .zip(cand_parts.iter())
        .all(|(r, c)| eq_component(r, c))
}

fn is_reparse_point_or_symlink(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Ok(true);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
                if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("metadata probe failed for `{}`: {err}", path.display())),
    }
}

/// Walks every existing path prefix starting from `root` to `target` and rejects symlinks / NTFS junctions (`N4`).
fn verify_no_reparse_escape(root: &Path, target: &Path) -> Result<(), String> {
    if is_reparse_point_or_symlink(root)? {
        return Err(format!("plan root `{}` is a symlink or reparse point", root.display()));
    }
    let Ok((_rp, root_parts)) = lexical_normalize_parts(root) else {
        return Err("invalid root path".to_string());
    };
    let Ok((_tp, target_parts)) = lexical_normalize_parts(target) else {
        return Err("invalid target path".to_string());
    };
    let mut cursor = root.to_path_buf();
    let mut deepest_existing = if root.exists() {
        Some(root.to_path_buf())
    } else {
        None
    };
    for part in target_parts.iter().skip(root_parts.len()) {
        cursor.push(part);
        if is_reparse_point_or_symlink(&cursor)? {
            return Err(format!(
                "symlink or NTFS junction rejected under plan path: `{}`",
                cursor.display()
            ));
        }
        if cursor.exists() {
            deepest_existing = Some(cursor.clone());
        } else {
            break;
        }
    }
    if root.exists()
        && let Some(existing) = deepest_existing
        && let (Ok(canon_root), Ok(canon_existing)) =
            (std::fs::canonicalize(root), std::fs::canonicalize(existing))
        && !is_path_within(&canon_existing, &canon_root, false)
    {
        return Err("canonicalized ancestor escapes plan_path".to_string());
    }
    Ok(())
}

/// Rejects trailing slashes and any `.` or `..` path segment on file write targets (`N4`/`N5`).
fn validate_clean_write_target_syntax(raw: &str) -> Result<(), String> {
    validate_clean_path_syntax(raw)?;
    if raw.ends_with('/') || raw.ends_with('\\') {
        return Err(format!(
            "trailing path separator forbidden on write target `{raw}`"
        ));
    }
    let after_drive = if has_windows_drive_prefix(raw) {
        &raw[2..]
    } else {
        raw
    };
    if let Some(dot_seg) = after_drive
        .split(['/', '\\'])
        .find(|seg| *seg == "." || *seg == "..")
    {
        return Err(format!(
            "dot segment `{dot_seg}` forbidden in write target `{raw}`"
        ));
    }
    Ok(())
}

fn rebuild_lexical_path(prefix: Option<String>, parts: &[String]) -> PathBuf {
    let mut out = if let Some(p) = prefix {
        PathBuf::from(format!("{p}{}", std::path::MAIN_SEPARATOR))
    } else if cfg!(not(windows)) {
        PathBuf::from("/")
    } else {
        PathBuf::new()
    };
    for part in parts {
        out.push(part);
    }
    out
}

fn normalize_component_leaf(segment: &str) -> String {
    let no_ads = if has_windows_drive_prefix(segment) {
        segment
    } else {
        segment.split(':').next().unwrap_or(segment)
    };
    no_ads
        .trim_end_matches(|c: char| c == '.' || c == ' ')
        .to_ascii_lowercase()
}

fn is_plan_lock_parts(parts: &[String]) -> bool {
    parts
        .iter()
        .any(|p| normalize_component_leaf(p) == "plan.lock.json")
}

fn is_forbidden_governance_parts(parts: &[String]) -> bool {
    if let Some(leaf) = parts.last() {
        let leaf_norm = normalize_component_leaf(leaf);
        if leaf_norm == "agents.md" || leaf_norm == "glossary.md" {
            return true;
        }
    }
    parts.windows(2).any(|w| {
        normalize_component_leaf(&w[0]) == "docs" && normalize_component_leaf(&w[1]) == "adr"
    })
}

pub fn is_plan_readonly_safe_read(effect_class: &str) -> bool {
    matches!(
        effect_class,
        "fs.read"
            | "acp.fs.read_text_file"
            | "git.read"
            | "git.status"
            | "git.log"
            | "git.diff"
            | "git.blame"
            | "git.show"
            | "brain.query"
    ) || effect_class.starts_with("read.")
        || effect_class.starts_with("code_index.")
}

fn is_plan_readonly_write(effect_class: &str) -> bool {
    matches!(
        effect_class,
        "fs.write"
            | "fs.create"
            | "fs.rename"
            | "fs.delete"
            | "fs.delete.bulk"
            | "acp.fs.write_text_file"
            | "provider.grant.fs.write"
    )
}

/// Evaluates whether a proposed effect conforms to the active `PLAN_READONLY` session (`R16 §4.6`).
pub fn evaluate_plan_readonly_effect_with_controls(
    session: &StoredPlanSession,
    effect_class: &str,
    exact_target: &str,
    scopes: &[String],
    controls: PlanReadonlyMutationControls,
) -> Option<PolicyDecision> {
    if controls.skip_plan_readonly_floor {
        return None;
    }

    if session.state == "INVALIDATED" && !is_plan_readonly_safe_read(effect_class) {
        return Some(PolicyDecision::Deny {
            reason: "plan_session_invalidated: plan violated; re-validation required before writes or approval".to_string(),
            rule_id: Some("floor:plan_readonly_invalidated".to_string()),
        });
    }

    // N15: direct non-read mutations to plan.lock.json are forbidden during planning (Approve effect writes it).
    let resolved_target_for_lock = resolve_against_workspace(&session.workspace_root, exact_target);
    let target_is_plan_lock = match lexical_normalize_parts(&resolved_target_for_lock) {
        Ok((_, parts)) => is_plan_lock_parts(&parts),
        Err(_) => exact_target
            .split(['/', '\\'])
            .any(|s| normalize_component_leaf(s) == "plan.lock.json"),
    };
    if !controls.skip_plan_lock_guard
        && !is_plan_readonly_safe_read(effect_class)
        && target_is_plan_lock
        && effect_class != "plan.approve_lock"
    {
        return Some(PolicyDecision::Deny {
            reason: "plan_lock_approve_only: direct writes to plan.lock.json are denied in PLAN_READONLY (`N15`)".to_string(),
            rule_id: Some("floor:plan_lock_approve_only".to_string()),
        });
    }

    if is_plan_readonly_safe_read(effect_class) {
        return Some(PolicyDecision::Allow {
            reason: "plan_readonly_safe_read".to_string(),
        });
    }

    // N8: MCP tools allowed ONLY when manifest declares read-only (`mcp_readonly_manifest`).
    if effect_class.starts_with("mcp.") {
        if scopes.iter().any(|s| s == "mcp_readonly_manifest") {
            return Some(PolicyDecision::Allow {
                reason: "plan_readonly_mcp_allowlist".to_string(),
            });
        }
        return Some(PolicyDecision::Deny {
            reason: format!(
                "plan_readonly_mcp_denied: MCP tool `{effect_class}` lacks `mcp_readonly_manifest` read-only grant (`N8`)"
            ),
            rule_id: Some("floor:plan_readonly_mcp".to_string()),
        });
    }

    // N6 / N7: process spawn, terminals, shells, builds, git mutations, PRs, missions, continuations denied.
    if effect_class.starts_with("process.")
        || effect_class.starts_with("shell.")
        || effect_class.starts_with("terminal.")
        || effect_class.starts_with("pty.")
        || effect_class.starts_with("mission.")
        || effect_class.starts_with("continuation.")
        || effect_class.starts_with("pr.")
        || effect_class.starts_with("git.")
    {
        return Some(PolicyDecision::Deny {
            reason: format!(
                "plan_readonly_forbidden_effect: `{effect_class}` cannot execute in PLAN_READONLY (`N6`/`N7`)"
            ),
            rule_id: Some("floor:plan_readonly_effect".to_string()),
        });
    }

    // D1 / N1..N5 / N16: filesystem writes strictly confined inside `session.plan_path`.
    if is_plan_readonly_write(effect_class) {
        if controls.skip_plan_path_scope_guard {
            return Some(PolicyDecision::Allow {
                reason: "mutation_control:skip_plan_path_scope_guard".to_string(),
            });
        }
        if let Err(err) = validate_clean_write_target_syntax(exact_target) {
            return Some(PolicyDecision::Deny {
                reason: format!("plan_readonly_invalid_path: {err} (`N5`)"),
                rule_id: Some("floor:plan_readonly_syntax".to_string()),
            });
        }
        let resolved_ws = Path::new(&session.workspace_root);
        let resolved_plan = Path::new(&session.plan_path);
        let resolved_target = resolve_against_workspace(&session.workspace_root, exact_target);
        let Ok((_, target_parts)) = lexical_normalize_parts(&resolved_target) else {
            return Some(PolicyDecision::Deny {
                reason: format!(
                    "plan_readonly_outside_plan_path: invalid target path `{exact_target}`"
                ),
                rule_id: Some("floor:plan_readonly_scope".to_string()),
            });
        };
        if is_forbidden_governance_parts(&target_parts) {
            return Some(PolicyDecision::Deny {
                reason: format!(
                    "plan_readonly_outside_plan_path: governance file `{exact_target}` cannot be modified in PLAN_READONLY (`N16`)"
                ),
                rule_id: Some("floor:plan_readonly_scope".to_string()),
            });
        }
        if is_plan_lock_parts(&target_parts) && !controls.skip_plan_lock_guard {
            return Some(PolicyDecision::Deny {
                reason: "plan_lock_approve_only: direct writes to plan.lock.json are denied in PLAN_READONLY (`N15`)".to_string(),
                rule_id: Some("floor:plan_lock_approve_only".to_string()),
            });
        }
        if !is_path_within(&resolved_target, resolved_plan, true) {
            return Some(PolicyDecision::Deny {
                reason: format!(
                    "plan_readonly_outside_plan_path: target `{exact_target}` escapes `{}` (`N1`..`N3`/`N16`)",
                    session.plan_path
                ),
                rule_id: Some("floor:plan_readonly_scope".to_string()),
            });
        }
        if !controls.skip_symlink_check {
            if let Err(err) = verify_no_reparse_escape(resolved_ws, &resolved_target) {
                return Some(PolicyDecision::Deny {
                    reason: format!("plan_readonly_symlink_escape: {err} (`N4`)"),
                    rule_id: Some("floor:plan_readonly_symlink".to_string()),
                });
            }
            if resolved_ws.exists()
                && resolved_plan.exists()
                && let (Ok(canon_ws), Ok(canon_plan)) =
                    (std::fs::canonicalize(resolved_ws), std::fs::canonicalize(resolved_plan))
                && !is_path_within(&canon_plan, &canon_ws, true)
            {
                return Some(PolicyDecision::Deny {
                    reason: "plan_readonly_symlink_escape: canonical plan_path escapes workspace_root (`N4`)"
                        .to_string(),
                    rule_id: Some("floor:plan_readonly_symlink".to_string()),
                });
            }
        }
        return Some(PolicyDecision::Allow {
            reason: format!(
                "plan_readonly_allow: write confined inside `{}` (`D1`)",
                session.plan_path
            ),
        });
    }

    // Fail closed for any unrecognized mutating effect class.
    Some(PolicyDecision::Deny {
        reason: format!("plan_readonly_denied: `{effect_class}` not permitted in PLAN_READONLY"),
        rule_id: Some("floor:plan_readonly_default".to_string()),
    })
}

pub fn extract_plan_session_id<'a>(
    explicit_session_id: Option<&'a str>,
    scopes: &'a [String],
) -> Result<Option<&'a str>, EffectError> {
    let scope_id = scopes
        .iter()
        .find_map(|s| s.strip_prefix("plan_readonly_session:"))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit = explicit_session_id.map(str::trim).filter(|s| !s.is_empty());
    match (explicit, scope_id) {
        (Some(a), Some(b)) if a != b => Err(EffectError::InvalidInput(format!(
            "conflicting plan_session_id `{a}` vs scope `{b}`"
        ))),
        (Some(a), _) => Ok(Some(a)),
        (None, Some(b)) => Ok(Some(b)),
        (None, None) => Ok(None),
    }
}

pub struct ResolvedPlanPropose {
    pub session_id: Option<String>,
    pub decision: Option<PolicyDecision>,
    pub active_session_state: Option<String>,
}

pub fn resolve_and_evaluate_propose_with_plan_session(
    store: &LedgerStore,
    project_id: &str,
    thread_id_or_mission: &str,
    explicit_session_id: Option<&str>,
    effect_class: &str,
    exact_target: &str,
    scopes: &[String],
    controls: PlanReadonlyMutationControls,
) -> Result<ResolvedPlanPropose, EffectError> {
    let explicit = extract_plan_session_id(explicit_session_id, scopes)?;
    let caller_thread = thread_id_or_mission.trim();
    if let Some(session_id) = explicit {
        if controls.skip_plan_readonly_floor {
            return Ok(ResolvedPlanPropose {
                session_id: Some(session_id.to_string()),
                decision: None,
                active_session_state: None,
            });
        }
        let Some(session) = store.get_plan_session_by_id(session_id)? else {
            return Ok(ResolvedPlanPropose {
                session_id: Some(session_id.to_string()),
                decision: Some(PolicyDecision::Deny {
                    reason: format!("plan_session_not_found: `{session_id}`"),
                    rule_id: Some("floor:plan_readonly_missing".to_string()),
                }),
                active_session_state: None,
            });
        };
        if session.project_id != project_id {
            return Ok(ResolvedPlanPropose {
                session_id: Some(session_id.to_string()),
                decision: Some(PolicyDecision::Deny {
                    reason: format!(
                        "plan_session_project_mismatch: `{session_id}` does not belong to project `{project_id}`"
                    ),
                    rule_id: Some("floor:plan_readonly_project".to_string()),
                }),
                active_session_state: Some(session.state),
            });
        }
        if caller_thread.is_empty() || session.thread_id != caller_thread {
            return Ok(ResolvedPlanPropose {
                session_id: Some(session_id.to_string()),
                decision: Some(PolicyDecision::Deny {
                    reason: format!(
                        "plan_session_thread_mismatch: `{session_id}` belongs to thread `{}`, got `{caller_thread}`",
                        session.thread_id
                    ),
                    rule_id: Some("floor:plan_readonly_thread".to_string()),
                }),
                active_session_state: Some(session.state),
            });
        }
        if session.state == "CLOSED" {
            return Ok(ResolvedPlanPropose {
                session_id: Some(session_id.to_string()),
                decision: Some(PolicyDecision::Deny {
                    reason: format!("plan_session_closed: `{session_id}` is already closed"),
                    rule_id: Some("floor:plan_readonly_closed".to_string()),
                }),
                active_session_state: Some(session.state),
            });
        }
        let state = session.state.clone();
        let decision = evaluate_plan_readonly_effect_with_controls(
            &session,
            effect_class,
            exact_target,
            scopes,
            controls,
        );
        return Ok(ResolvedPlanPropose {
            session_id: Some(session_id.to_string()),
            decision,
            active_session_state: Some(state),
        });
    }

    if !caller_thread.is_empty()
        && let Some(session) = store.get_latest_plan_session_by_thread(project_id, caller_thread)?
        && (session.state == "ACTIVE" || session.state == "INVALIDATED")
    {
        let sid = session.session_id.clone();
        if controls.skip_plan_readonly_floor {
            return Ok(ResolvedPlanPropose {
                session_id: Some(sid),
                decision: None,
                active_session_state: Some(session.state),
            });
        }
        let state = session.state.clone();
        let decision = evaluate_plan_readonly_effect_with_controls(
            &session,
            effect_class,
            exact_target,
            scopes,
            controls,
        );
        return Ok(ResolvedPlanPropose {
            session_id: Some(sid),
            decision,
            active_session_state: Some(state),
        });
    }

    Ok(ResolvedPlanPropose {
        session_id: None,
        decision: None,
        active_session_state: None,
    })
}

pub fn open_plan_session(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &PlanSessionOpenRequestPayload,
    principal: &str,
) -> Result<PlanSessionResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let thread_id = require_nonempty_trimmed("thread_id", &payload.thread_id)?;
    let workspace_root_raw = require_nonempty_trimmed("workspace_root", &payload.workspace_root)?;
    let plan_path_raw = require_nonempty_trimmed("plan_path", &payload.plan_path)?;
    let base_commit = require_nonempty_trimmed("base_commit", &payload.base_commit)?;
    let coverage_status = require_nonempty_trimmed("coverage_status", &payload.coverage_status)?;
    if coverage_status != "MEDIATED_ONLY" && coverage_status != "UNKNOWN" {
        return Err(EffectError::InvalidInput(format!(
            "invalid coverage_status `{coverage_status}`; expected MEDIATED_ONLY or UNKNOWN"
        )));
    }
    validate_no_raw_secrets(
        &[
            ("project_id", project_id),
            ("thread_id", thread_id),
            ("workspace_root", workspace_root_raw),
            ("plan_path", plan_path_raw),
            ("base_commit", base_commit),
            ("coverage_status", coverage_status),
        ],
        &[],
    )?;

    validate_clean_path_syntax(workspace_root_raw).map_err(EffectError::InvalidInput)?;
    validate_clean_path_syntax(plan_path_raw).map_err(EffectError::InvalidInput)?;

    if let Some(existing) = store.get_latest_plan_session_by_thread(project_id, thread_id)? {
        if existing.state == "INVALIDATED" {
            return Err(EffectError::PolicyDenied(format!(
                "plan session `{}` for thread `{thread_id}` is INVALIDATED; cannot open another session before explicit user re-validation",
                existing.session_id
            )));
        }
        if existing.state == "ACTIVE" {
            return Err(EffectError::PolicyDenied(format!(
                "plan session `{}` for thread `{thread_id}` is already ACTIVE; close it before opening another",
                existing.session_id
            )));
        }
    }

    let workspace_raw_path = Path::new(workspace_root_raw);
    let (ws_prefix, ws_parts) =
        lexical_normalize_parts(workspace_raw_path).map_err(EffectError::InvalidInput)?;
    let workspace_norm = rebuild_lexical_path(ws_prefix, &ws_parts);
    let workspace_norm_str = workspace_norm.to_string_lossy().to_string();

    let resolved_plan_raw = resolve_against_workspace(&workspace_norm_str, plan_path_raw);
    let (plan_prefix, plan_parts) =
        lexical_normalize_parts(&resolved_plan_raw).map_err(EffectError::InvalidInput)?;
    let resolved_plan = rebuild_lexical_path(plan_prefix, &plan_parts);

    if !is_path_within(&resolved_plan, &workspace_norm, true) {
        return Err(EffectError::PolicyDenied(format!(
            "plan_path `{plan_path_raw}` must be a strict subdirectory inside workspace_root `{workspace_root_raw}`"
        )));
    }
    if is_forbidden_governance_parts(&plan_parts) || is_plan_lock_parts(&plan_parts) {
        return Err(EffectError::PolicyDenied(format!(
            "plan_path `{plan_path_raw}` cannot target protected governance paths or plan.lock.json (`N15`/`N16`)"
        )));
    }
    verify_no_reparse_escape(&workspace_norm, &resolved_plan).map_err(EffectError::PolicyDenied)?;

    let resolved_plan_str = resolved_plan.to_string_lossy().to_string();
    let nonce = PLAN_SESSION_NONCE.fetch_add(1, Ordering::Relaxed);
    let ts_ms = now_millis();
    let mut hasher = Sha256::new();
    hasher.update(project_id.as_bytes());
    hasher.update(b"|");
    hasher.update(thread_id.as_bytes());
    hasher.update(b"|");
    hasher.update(resolved_plan_str.as_bytes());
    hasher.update(b"|");
    hasher.update(base_commit.as_bytes());
    hasher.update(b"|");
    hasher.update(ts_ms.to_le_bytes());
    hasher.update(nonce.to_le_bytes());
    let digest = hasher.finalize();
    let short_hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    let session_id = format!("plan-{short_hex}");

    let caller = payload
        .principal_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(principal);

    let event_payload = serde_json::json!({
        "session_id": session_id,
        "project_id": project_id,
        "thread_id": thread_id,
        "workspace_root": workspace_norm_str,
        "plan_path": resolved_plan_str,
        "base_commit": base_commit,
        "coverage_status": coverage_status,
        "fencing_epoch": fencing_epoch.get(),
        "caller_principal": caller,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "plan.session.opened",
        project_id,
        &session_id,
        caller,
        event_payload,
        ts_ms,
    )?;

    let session = store.get_plan_session_by_id(&session_id)?.map(stored_to_wire);
    Ok(PlanSessionResponsePayload {
        session,
        ledger_seq: Some(ledger_seq),
        ledger_hash: Some(ledger_hash),
    })
}

pub fn get_plan_session(
    store: &LedgerStore,
    payload: &PlanSessionGetRequestPayload,
) -> Result<PlanSessionResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let stored = if let Some(sid) = payload.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        store.get_plan_session_by_id(sid)?
    } else if let Some(tid) = payload.thread_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        store.get_latest_plan_session_by_thread(project_id, tid)?
    } else {
        return Err(EffectError::InvalidInput(
            "either session_id or thread_id must be provided".to_string(),
        ));
    };

    if let Some(ref s) = stored
        && s.project_id != project_id
    {
        return Err(EffectError::InvalidGrant(format!(
            "plan session `{}` does not belong to project `{project_id}`",
            s.session_id
        )));
    }

    let wire = stored.map(stored_to_wire);
    let ledger_seq = wire.as_ref().map(|s| s.ledger_seq);
    let ledger_hash = wire.as_ref().map(|s| s.ledger_hash.clone());
    Ok(PlanSessionResponsePayload {
        session: wire,
        ledger_seq,
        ledger_hash,
    })
}

pub fn invalidate_plan_session(
    store: &mut LedgerStore,
    payload: &PlanSessionInvalidateRequestPayload,
    principal: &str,
) -> Result<PlanSessionResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let session_id = require_nonempty_trimmed("session_id", &payload.session_id)?;
    let reason = require_nonempty_trimmed("reason", &payload.reason)?;
    let mut check_fields: Vec<(&str, &str)> = vec![
        ("project_id", project_id),
        ("session_id", session_id),
        ("reason", reason),
    ];
    for p in &payload.violated_paths {
        check_fields.push(("violated_paths", p.as_str()));
    }
    validate_no_raw_secrets(&check_fields, &[])?;

    let existing = store
        .get_plan_session_by_id(session_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown plan session `{session_id}`")))?;
    if existing.project_id != project_id {
        return Err(EffectError::InvalidGrant(format!(
            "plan session `{session_id}` does not belong to project `{project_id}`"
        )));
    }
    // Idempotent when already CLOSED so historical closes never emit updated_seq bumps.
    if existing.state == "CLOSED" {
        return Ok(PlanSessionResponsePayload {
            session: Some(stored_to_wire(existing)),
            ledger_seq: None,
            ledger_hash: None,
        });
    }

    let event_payload = serde_json::json!({
        "session_id": session_id,
        "project_id": project_id,
        "reason": reason,
        "violated_paths": payload.violated_paths,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "PLAN_PROFILE_VIOLATION",
        project_id,
        session_id,
        principal,
        event_payload,
        now_millis(),
    )?;

    let session = store.get_plan_session_by_id(session_id)?.map(stored_to_wire);
    Ok(PlanSessionResponsePayload {
        session,
        ledger_seq: Some(ledger_seq),
        ledger_hash: Some(ledger_hash),
    })
}

pub fn close_plan_session(
    store: &mut LedgerStore,
    payload: &PlanSessionCloseRequestPayload,
    principal: &str,
) -> Result<PlanSessionResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let session_id = require_nonempty_trimmed("session_id", &payload.session_id)?;
    if let Some(reason) = payload.reason.as_deref() {
        validate_no_raw_secrets(&[("reason", reason)], &[])?;
    }

    let existing = store
        .get_plan_session_by_id(session_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown plan session `{session_id}`")))?;
    if existing.project_id != project_id {
        return Err(EffectError::InvalidGrant(format!(
            "plan session `{session_id}` does not belong to project `{project_id}`"
        )));
    }
    // Idempotent when already CLOSED so historical closes never emit updated_seq bumps.
    if existing.state == "CLOSED" {
        return Ok(PlanSessionResponsePayload {
            session: Some(stored_to_wire(existing)),
            ledger_seq: None,
            ledger_hash: None,
        });
    }

    let event_payload = serde_json::json!({
        "session_id": session_id,
        "project_id": project_id,
        "reason": payload.reason.as_deref().unwrap_or("closed"),
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "plan.session.closed",
        project_id,
        session_id,
        principal,
        event_payload,
        now_millis(),
    )?;

    let session = store.get_plan_session_by_id(session_id)?.map(stored_to_wire);
    Ok(PlanSessionResponsePayload {
        session,
        ledger_seq: Some(ledger_seq),
        ledger_hash: Some(ledger_hash),
    })
}
