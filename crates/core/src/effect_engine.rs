#![forbid(unsafe_code)]

//! C-04 unified effect engine backed by [`LedgerStore`] and [`crate::policy`].
//!
//! Enforces:
//! - `17 §6` logical operation identity + `OPID-01` input-digest conflict detection
//! - `T6` secret-handle boundary (raw credentials rejected before ledger write)
//! - `EFF-01` & `T13` grant validity, expiry, single dispatch, and dispatch-time policy revalidation
//! - `17 §1` R-1/R-2/R-3 reconciliation + process-loss UNKNOWN transition

use std::collections::BTreeSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zain_contracts::{
    EffectDispatchRequestPayload, EffectDispatchResponsePayload, EffectProposeRequestPayload,
    EffectProposeResponsePayload, EffectReconcileRequestPayload, EffectReconcileResponsePayload,
    EffectReportRequestPayload, EffectReportResponsePayload, FencingEpoch,
    GrantListRequestPayload, GrantListResponsePayload, GrantRevokeRequestPayload,
    GrantRevokeResponsePayload, GrantSummaryWire, OpenDispatchWire,
    OpenDispatchesRequestPayload, OpenDispatchesResponsePayload, PolicyRuleWire,
    PolicySetRequestPayload, PolicySetResponsePayload, ProtocolErrorCode, ProtocolVersion,
    ReconciledDispatchOutcomeWire,
};

use crate::ledger::{LedgerStore, LedgerStoreError, StoredDispatch, StoredGrant, StoredPolicy};
use crate::policy::{
    ExplicitDecision, PermissionMode, PolicyDecision, PolicyEvalInput, PolicyRule, ProjectPolicy,
    evaluate_policy, evaluate_policy_with_reviewer_floor_flag,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayClass {
    Safe,
    Reconcilable,
    Never,
}

impl ReplayClass {
    pub fn classify(effect_class: &str) -> Self {
        if matches!(
            effect_class,
            "ledger.verify"
                | "fs.read"
                | "acp.fs.read_text_file"
                | "git.status"
                | "git.read"
                | "git.log"
                | "git.diff"
                | "git.blame"
                | "git.show"
                | "brain.query"
                | "review.run"
                | "review.disposition"
        ) || effect_class.starts_with("read.")
            || effect_class.starts_with("code_index.")
        {
            Self::Safe
        } else if matches!(
            effect_class,
            "acp.fs.write"
                | "acp.fs.write_text_file"
                | "fs.write"
                | "fs.create"
                | "fs.mkdir"
                | "fs.rename"
                | "fs.edit"
                | "fs.move"
                | "fs.delete"
                | "git.commit"
                | "git.ref.update"
                | "git.pr.merge"
                | "api.idempotent"
                | "api.keyed"
                | "browser.download"
                | "continuation.fire"
                | "brain.record"
        ) {
            Self::Reconcilable
        } else {
            Self::Never
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "SAFE" => Self::Safe,
            "RECONCILABLE" => Self::Reconcilable,
            _ => Self::Never,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Safe => "SAFE",
            Self::Reconcilable => "RECONCILABLE",
            Self::Never => "NEVER",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionOutcome {
    Applied,
    NotApplied,
    Unknown,
}

impl ExecutionOutcome {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "APPLIED" | "CONFIRMED_APPLIED" => Ok(Self::Applied),
            "NOT_APPLIED" | "CONFIRMED_NOT_APPLIED" => Ok(Self::NotApplied),
            "UNKNOWN" | "EFFECT_OUTCOME_UNKNOWN" | "FAILED_WITHOUT_EFFECT_PROVEN" => {
                Ok(Self::Unknown)
            }
            other => Err(format!("unknown execution outcome `{other}`")),
        }
    }

    pub const fn canonical_str(self) -> &'static str {
        match self {
            Self::Applied => "APPLIED",
            Self::NotApplied => "NOT_APPLIED",
            Self::Unknown => "UNKNOWN",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentObservation {
    ContentEquivalent,
    ContentDifferent,
    NotObserved,
}

impl ContentObservation {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "CONTENT_EQUIVALENT" => Ok(Self::ContentEquivalent),
            "CONTENT_DIFFERENT" => Ok(Self::ContentDifferent),
            "NOT_OBSERVED" => Ok(Self::NotObserved),
            other => Err(format!("unknown content_observation `{other}`")),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ContentEquivalent => "CONTENT_EQUIVALENT",
            Self::ContentDifferent => "CONTENT_DIFFERENT",
            Self::NotObserved => "NOT_OBSERVED",
        }
    }
}

#[derive(Debug)]
pub enum EffectError {
    InvalidInput(String),
    SecretBoundaryViolation(String),
    OperationInputConflict { logical_operation_id: String },
    InvalidGrant(String),
    InvalidDispatch(String),
    PolicyDenied(String),
    Ledger(LedgerStoreError),
}

impl EffectError {
    pub const fn protocol_code(&self) -> ProtocolErrorCode {
        match self {
            Self::InvalidInput(_) => ProtocolErrorCode::MalformedMessage,
            Self::SecretBoundaryViolation(_) => ProtocolErrorCode::SecretBoundaryViolation,
            Self::OperationInputConflict { .. } => ProtocolErrorCode::OperationInputConflict,
            Self::InvalidGrant(_) => ProtocolErrorCode::InvalidGrant,
            Self::InvalidDispatch(_) => ProtocolErrorCode::InvalidDispatch,
            Self::PolicyDenied(_) => ProtocolErrorCode::PolicyDenied,
            Self::Ledger(_) => ProtocolErrorCode::LedgerError,
        }
    }
}

impl std::fmt::Display for EffectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidInput(msg) => write!(f, "invalid effect input: {msg}"),
            Self::SecretBoundaryViolation(msg) => {
                write!(f, "SECRET_BOUNDARY_VIOLATION: {msg}")
            }
            Self::OperationInputConflict {
                logical_operation_id,
            } => write!(
                f,
                "OPERATION_INPUT_CONFLICT for logical_operation_id={logical_operation_id}"
            ),
            Self::InvalidGrant(msg) => write!(f, "INVALID_GRANT: {msg}"),
            Self::InvalidDispatch(msg) => write!(f, "INVALID_DISPATCH: {msg}"),
            Self::PolicyDenied(msg) => write!(f, "POLICY_DENIED: {msg}"),
            Self::Ledger(err) => write!(f, "{err}"),
        }
    }
}

impl From<LedgerStoreError> for EffectError {
    fn from(value: LedgerStoreError) -> Self {
        Self::Ledger(value)
    }
}

pub(crate) fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn is_redacted_value_prefix(rest: &str) -> bool {
    let trimmed = rest.trim_start_matches([' ', '\t']);
    for marker in [
        "[redacted_token]",
        "[redacted_private_key]",
        "[redacted_jwt]",
        "[redacted]",
        "'[redacted]'",
        "\"[redacted]\"",
    ] {
        if let Some(after) = trimmed.strip_prefix(marker) {
            let next_continues_token = after
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
            if !next_continues_token {
                return true;
            }
        }
    }
    false
}

fn contains_raw_secret(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    for needle in [
        "sk-ant-",
        "sk-proj-",
        "sk-or-",
        "sk-svcacct-",
        "ghp_",
        "gho_",
        "ghu_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xoxe-",
        "xoxa-",
        "glpat-",
        "npm_",
        "pypi_",
        "-----begin ",
    ] {
        if lower.contains(needle) {
            return true;
        }
    }
    for needle in [
        "bearer ",
        "api_key=",
        "apikey=",
        "secret_key=",
        "access_token=",
        "password=",
    ] {
        for (idx, _) in lower.match_indices(needle) {
            let rest = &lower[idx + needle.len()..];
            if !is_redacted_value_prefix(rest) {
                return true;
            }
        }
    }
    if let Some(pos) = value.find("AIza") {
        let rest = &value[pos + 4..];
        let key_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            .count();
        if key_len >= 16 {
            return true;
        }
    }
    if let Some(pos) = value.find("AKIA") {
        let rest = &value[pos + 4..];
        let alnum_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric())
            .count();
        if alnum_len >= 12 {
            return true;
        }
    }
    let lower_bytes = lower.as_bytes();
    for (idx, _) in lower.match_indices("sk-") {
        if idx == 0 || !lower_bytes[idx - 1].is_ascii_alphanumeric() {
            let tok_len = lower_bytes[idx + 3..]
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                .count();
            if tok_len >= 12 {
                return true;
            }
        }
    }
    let val_bytes = value.as_bytes();
    for (idx, _) in value.match_indices("eyJ") {
        if idx == 0 || !val_bytes[idx - 1].is_ascii_alphanumeric() {
            let hdr_len = val_bytes[idx..]
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                .count();
            if hdr_len >= 10 && value[idx + hdr_len..].starts_with(".eyJ") {
                let pay_len = val_bytes[idx + hdr_len + 1..]
                    .iter()
                    .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                    .count();
                if pay_len >= 10 {
                    return true;
                }
            }
        }
    }
    for (scheme_pos, _) in lower.match_indices("://") {
        let rest = &lower[scheme_pos + 3..];
        let host_part = rest
            .split(|c: char| c == '/' || c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ')'))
            .next()
            .unwrap_or("");
        if let Some((userinfo, _)) = host_part.split_once('@')
            && let Some((_, pass)) = userinfo.split_once(':')
            && pass != "[redacted]"
        {
            return true;
        }
    }
    false
}

fn validate_secret_handle(handle: &str) -> Result<(), EffectError> {
    if contains_raw_secret(handle) {
        return Err(EffectError::SecretBoundaryViolation(
            "secret_handles entry resembles a raw credential".to_string(),
        ));
    }
    let Some((prefix, suffix)) = handle.split_once(':') else {
        return Err(EffectError::SecretBoundaryViolation(
            "secret_handles must use `keyring:<id>` or `handle:<id>` references".to_string(),
        ));
    };
    if !matches!(prefix, "keyring" | "handle")
        || suffix.is_empty()
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/' | b':'))
    {
        return Err(EffectError::SecretBoundaryViolation(format!(
            "invalid secret handle format `{prefix}`"
        )));
    }
    Ok(())
}

pub(crate) fn validate_no_raw_secrets(fields: &[(&str, &str)], handles: &[String]) -> Result<(), EffectError> {
    for (name, val) in fields {
        if contains_raw_secret(val) {
            return Err(EffectError::SecretBoundaryViolation(format!(
                "raw credential material rejected in `{name}` before ledger write"
            )));
        }
    }
    for handle in handles {
        validate_secret_handle(handle)?;
    }
    Ok(())
}

pub(crate) fn load_project_policy(
    store: &LedgerStore,
    project_id: &str,
) -> Result<ProjectPolicy, EffectError> {
    match store.get_project_policy(project_id)? {
        Some(StoredPolicy {
            project_id,
            mode,
            rules_json,
            critical_scopes_json,
            ..
        }) => {
            let parsed_mode = PermissionMode::parse(&mode).unwrap_or(PermissionMode::Manual);
            let wire_rules: Vec<PolicyRuleWire> =
                serde_json::from_str(&rules_json).unwrap_or_default();
            let rules: Vec<PolicyRule> = wire_rules
                .iter()
                .filter_map(|wire| PolicyRule::from_wire(wire).ok())
                .collect();
            let extra_scopes: Vec<String> =
                serde_json::from_str(&critical_scopes_json).unwrap_or_default();
            Ok(ProjectPolicy {
                project_id,
                mode: parsed_mode,
                rules,
                critical_scopes: ProjectPolicy::merge_critical_scopes(&extra_scopes),
                has_explicit_store_entry: true,
            })
        }
        None => Ok(ProjectPolicy::default_for_project(
            project_id,
            PermissionMode::Manual,
        )),
    }
}

fn resolve_logical_operation_id(
    payload: &EffectProposeRequestPayload,
    principal_label: &str,
) -> Result<String, EffectError> {
    let trimmed = payload.logical_operation_id.trim();
    if !trimmed.is_empty() {
        return Ok(trimmed.to_string());
    }
    let principal_id = payload
        .principal_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(principal_label);
    let mission_id = payload
        .mission_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidInput(
                "logical_operation_id or (mission_id + client_operation_key) is required"
                    .to_string(),
            )
        })?;
    let client_key = payload
        .client_operation_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidInput(
                "logical_operation_id or (mission_id + client_operation_key) is required"
                    .to_string(),
            )
        })?;

    let mut hasher = Sha256::new();
    hasher.update(b"zain-op-id-v1\0");
    hasher.update(principal_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(mission_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(client_key.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(format!("op-{hex}"))
}

pub(crate) fn require_nonempty<'a>(name: &str, value: &'a str) -> Result<&'a str, EffectError> {
    if value.trim().is_empty() {
        Err(EffectError::InvalidInput(format!(
            "field `{name}` must be non-empty"
        )))
    } else {
        Ok(value)
    }
}

fn exact_target_allows_relative_path(exact_target: &str, relative_path: &str) -> bool {
    let rel_lower = relative_path
        .replace('\\', "/")
        .trim_matches('/')
        .to_ascii_lowercase();
    if rel_lower.is_empty() {
        return false;
    }
    let suffix = format!("/{rel_lower}");
    exact_target
        .split('|')
        .map(|seg| {
            seg.trim()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase()
        })
        .any(|seg| {
            let trimmed = seg.strip_prefix("./").unwrap_or(&seg);
            trimmed == rel_lower || trimmed.ends_with(&suffix)
        })
}

pub(crate) fn compute_retry_safety(
    replay_class: ReplayClass,
    outcome: ExecutionOutcome,
) -> &'static str {
    match (replay_class, outcome) {
        (_, ExecutionOutcome::Applied) => "ALREADY_APPLIED",
        (ReplayClass::Never, _) => "DO_NOT_RETRY_UNSAFE",
        (ReplayClass::Safe, _) => "SAFE_TO_RETRY",
        (ReplayClass::Reconcilable, ExecutionOutcome::NotApplied) => "SAFE_TO_RETRY",
        (ReplayClass::Reconcilable, ExecutionOutcome::Unknown) => "BLOCKED_PENDING_INBOX",
    }
}

pub fn set_project_policy(
    store: &mut LedgerStore,
    payload: &PolicySetRequestPayload,
    principal: &str,
) -> Result<PolicySetResponsePayload, EffectError> {
    let project_id = require_nonempty("project_id", &payload.project_id)?;
    let mode = PermissionMode::parse(&payload.mode).ok_or_else(|| {
        EffectError::InvalidInput(format!("unknown permission mode `{}`", payload.mode))
    })?;
    let mut rules = Vec::with_capacity(payload.rules.len());
    for wire_rule in &payload.rules {
        rules.push(PolicyRule::from_wire(wire_rule).map_err(EffectError::InvalidInput)?);
    }
    let rule_wires: Vec<PolicyRuleWire> = rules.iter().map(PolicyRule::to_wire).collect();
    let critical_scopes = ProjectPolicy::merge_critical_scopes(&payload.extra_critical_scopes);
    let event_payload = serde_json::json!({
        "project_id": project_id,
        "mode": mode.as_str(),
        "rules": rule_wires,
        "critical_scopes": critical_scopes,
    })
    .to_string();
    let (ledger_seq, ledger_hash) = store.append_event(
        "policy.updated",
        project_id,
        project_id,
        principal,
        event_payload,
        now_millis(),
    )?;
    Ok(PolicySetResponsePayload {
        project_id: project_id.to_string(),
        mode: mode.as_str().to_string(),
        critical_scopes,
        ledger_seq,
        ledger_hash,
    })
}

pub fn compute_allow_grant_id(
    logical_operation_id: &str,
    project_id: &str,
    input_digest: &str,
) -> String {
    let mut h = Sha256::new();
    h.update(b"zain-grant-v1\0");
    h.update(logical_operation_id.as_bytes());
    h.update(b"\0");
    h.update(project_id.as_bytes());
    h.update(b"\0");
    h.update(input_digest.as_bytes());
    let dig = h.finalize();
    let mut hex = String::with_capacity(24);
    for b in &dig[..12] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    format!("grant-{hex}")
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_approved_proposal_in_tx_args(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    grant: &StoredGrant,
    challenge_id: &str,
    decision_str: &str,
    scope_str: &str,
    approval_level: &str,
    claim_template: &str,
    used_credential_id: &str,
    used_kind: &str,
    new_sign_count: Option<u32>,
    totp_step: Option<u64>,
    principal_wire: &str,
) -> Result<(String, Option<String>, u64, String), EffectError> {
    resolve_approved_proposal_in_tx_args_with_expiry(
        store,
        fencing_epoch,
        grant,
        challenge_id,
        decision_str,
        scope_str,
        approval_level,
        claim_template,
        used_credential_id,
        used_kind,
        new_sign_count,
        totp_step,
        principal_wire,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_approved_proposal_in_tx_args_with_expiry(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    grant: &StoredGrant,
    challenge_id: &str,
    decision_str: &str,
    scope_str: &str,
    approval_level: &str,
    claim_template: &str,
    used_credential_id: &str,
    used_kind: &str,
    new_sign_count: Option<u32>,
    totp_step: Option<u64>,
    principal_wire: &str,
    grant_expires_at_ms: Option<u64>,
) -> Result<(String, Option<String>, u64, String), EffectError> {
    let ts_ms = now_millis();
    let scopes: Vec<String> = serde_json::from_str(&grant.scopes_json).unwrap_or_default();
    let handles: Vec<String> = serde_json::from_str(&grant.secret_handles_json).unwrap_or_default();
    let minted_grant_id = if decision_str == "ALLOW" {
        compute_allow_grant_id(
            &grant.logical_operation_id,
            &grant.project_id,
            &grant.input_digest,
        )
    } else {
        String::new()
    };

    let mut scoped_grant_id: Option<String> = None;
    let mut scoped_event_payload: Option<(String, String)> = None;
    if decision_str == "ALLOW" && (scope_str == "session" || scope_str == "persistent") {
        let scoped_op_id = format!("approval-scoped:{challenge_id}");
        let scoped_id =
            compute_allow_grant_id(&scoped_op_id, &grant.project_id, &grant.input_digest);
        let mut scoped_scopes = scopes.clone();
        let scope_marker = format!("grant_scope:{scope_str}");
        if !scoped_scopes.contains(&scope_marker) {
            scoped_scopes.push(scope_marker);
        }
        let scoped_effect_class = if grant.effect_class.starts_with("provider.grant.") {
            grant.effect_class.clone()
        } else {
            format!("provider.grant.{}", grant.effect_class)
        };
        let scoped_json = serde_json::json!({
            "logical_operation_id": scoped_op_id,
            "effect_class": scoped_effect_class,
            "exact_target": grant.exact_target,
            "input_digest": grant.input_digest,
            "principal_id": grant.principal_id,
            "mission_id": grant.mission_id,
            "attempt_id": serde_json::Value::Null,
            "mediation": "MEDIATED",
            "scopes": scoped_scopes,
            "secret_handles": handles,
            "permission_mode": "manual",
            "explicit_decision": "ALLOW",
            "authorization_grant_id": serde_json::Value::Null,
            "decision": "ALLOW",
            "grant_id": scoped_id,
            "replay_class": grant.replay_class,
            "policy_reason": format!("approved_standing_grant:{scope_str}:{approval_level}"),
            "fencing_epoch": fencing_epoch.get(),
            "expires_at_ms": grant_expires_at_ms,
            "approval_level": approval_level,
            "claim_template": claim_template,
            "approval_challenge_id": challenge_id,
        })
        .to_string();
        scoped_grant_id = Some(scoped_id);
        scoped_event_payload = Some((scoped_op_id, scoped_json));
    }

    let resolved_event_json = serde_json::json!({
        "challenge_id": challenge_id,
        "proposal_id": grant.grant_id,
        "logical_operation_id": grant.logical_operation_id,
        "decision": decision_str,
        "scope": scope_str,
        "approval_level": approval_level,
        "claim_template": claim_template,
        "used_credential_id": used_credential_id,
        "used_kind": used_kind,
        "new_sign_count": new_sign_count,
        "totp_step": totp_step,
        "grant_id": if minted_grant_id.is_empty() { None } else { Some(minted_grant_id.as_str()) },
        "scoped_grant_id": scoped_grant_id.as_deref(),
    })
    .to_string();

    let propose_resolution_json = serde_json::json!({
        "logical_operation_id": grant.logical_operation_id,
        "effect_class": grant.effect_class,
        "exact_target": grant.exact_target,
        "input_digest": grant.input_digest,
        "principal_id": grant.principal_id,
        "mission_id": grant.mission_id,
        "attempt_id": serde_json::Value::Null,
        "mediation": "MEDIATED",
        "scopes": scopes,
        "secret_handles": handles,
        "permission_mode": "manual",
        "explicit_decision": decision_str,
        "authorization_grant_id": serde_json::Value::Null,
        "decision": decision_str,
        "grant_id": minted_grant_id,
        "replay_class": grant.replay_class,
        "policy_reason": format!("approved_via_core:{approval_level}"),
        "fencing_epoch": fencing_epoch.get(),
        "expires_at_ms": grant_expires_at_ms.or(grant.expires_at_ms),
        "approval_level": approval_level,
        "claim_template": claim_template,
        "approval_challenge_id": challenge_id,
    })
    .to_string();

    store.append_event(
        "approval.resolved",
        &grant.project_id,
        challenge_id,
        principal_wire,
        resolved_event_json,
        ts_ms,
    )?;

    let (ledger_seq, ledger_hash) = store.append_event(
        "effect.propose",
        &grant.project_id,
        &grant.logical_operation_id,
        principal_wire,
        propose_resolution_json,
        ts_ms,
    )?;

    if let Some((scoped_op_id, scoped_json)) = scoped_event_payload {
        store.append_event(
            "effect.propose",
            &grant.project_id,
            scoped_op_id,
            principal_wire,
            scoped_json,
            ts_ms,
        )?;
    }

    Ok((minted_grant_id, scoped_grant_id, ledger_seq, ledger_hash))
}

pub fn propose_effect(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectProposeRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
) -> Result<EffectProposeResponsePayload, EffectError> {
    propose_effect_impl(
        store,
        protocol_version,
        fencing_epoch,
        payload,
        principal_wire,
        data_root,
        true,
        true,
        false,
        crate::plan_mode::PlanReadonlyMutationControls::STRICT,
    )
}

pub fn propose_effect_with_plan_controls(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectProposeRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    plan_controls: crate::plan_mode::PlanReadonlyMutationControls,
) -> Result<EffectProposeResponsePayload, EffectError> {
    propose_effect_impl(
        store,
        protocol_version,
        fencing_epoch,
        payload,
        principal_wire,
        data_root,
        true,
        true,
        false,
        plan_controls,
    )
}

pub fn propose_effect_with_reviewer_floor_control(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectProposeRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    skip_reviewer_readonly_floor: bool,
) -> Result<EffectProposeResponsePayload, EffectError> {
    propose_effect_impl(
        store,
        protocol_version,
        fencing_epoch,
        payload,
        principal_wire,
        data_root,
        true,
        true,
        skip_reviewer_readonly_floor,
        crate::plan_mode::PlanReadonlyMutationControls::STRICT,
    )
}

#[allow(clippy::too_many_arguments)]
fn propose_effect_impl(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectProposeRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    enforce_secret_guard: bool,
    enforce_opid_conflict_guard: bool,
    skip_reviewer_readonly_floor: bool,
    plan_controls: crate::plan_mode::PlanReadonlyMutationControls,
) -> Result<EffectProposeResponsePayload, EffectError> {
    let project_id = require_nonempty("project_id", &payload.project_id)?;
    let effect_class = require_nonempty("effect_class", &payload.effect_class)?;
    let exact_target = require_nonempty("exact_target", &payload.exact_target)?;
    let input_digest = require_nonempty("input_digest", &payload.input_digest)?;
    let mut scopes = payload.scopes.clone().unwrap_or_default();
    let handles = payload.secret_handles.clone().unwrap_or_default();

    let mut check_fields: Vec<(&str, &str)> = vec![
        ("logical_operation_id", &payload.logical_operation_id),
        ("effect_class", effect_class),
        ("exact_target", exact_target),
        ("input_digest", input_digest),
        ("project_id", project_id),
    ];
    if let Some(val) = payload.principal_id.as_deref() {
        check_fields.push(("principal_id", val));
    }
    if let Some(val) = payload.mission_id.as_deref() {
        check_fields.push(("mission_id", val));
    }
    if let Some(val) = payload.client_operation_key.as_deref() {
        check_fields.push(("client_operation_key", val));
    }
    if let Some(val) = payload.attempt_id.as_deref() {
        check_fields.push(("attempt_id", val));
    }
    if let Some(val) = payload.mediation.as_deref() {
        check_fields.push(("mediation", val));
    }
    if let Some(val) = payload.authorization_grant_id.as_deref() {
        check_fields.push(("authorization_grant_id", val));
    }
    for s in &scopes {
        check_fields.push(("scopes", s));
    }
    if enforce_secret_guard {
        validate_no_raw_secrets(&check_fields, &handles)?;
    }

    let requested_mode = match payload.permission_mode.as_deref() {
        Some(raw) => Some(PermissionMode::parse(raw).ok_or_else(|| {
            EffectError::InvalidInput(format!("unknown permission mode `{raw}`"))
        })?),
        None => None,
    };
    let explicit_decision = match payload.explicit_decision.as_deref() {
        Some(raw) => Some(ExplicitDecision::parse(raw).map_err(EffectError::InvalidInput)?),
        None => None,
    };

    let mediation = match payload.mediation.as_deref() {
        None => "MEDIATED",
        Some("MEDIATED") => "MEDIATED",
        Some("UNMEDIATED") => "UNMEDIATED",
        Some(other) => {
            return Err(EffectError::InvalidInput(format!(
                "invalid mediation tag `{other}`; expected MEDIATED or UNMEDIATED"
            )));
        }
    };

    let logical_operation_id = resolve_logical_operation_id(payload, principal_wire)?;
    let caller_principal_id = payload.principal_id.as_deref().unwrap_or(principal_wire);
    if !skip_reviewer_readonly_floor
        && crate::approval::is_reviewer_readonly_principal(caller_principal_id)
        && !scopes.iter().any(|s| s == "review_readonly_session")
    {
        scopes.push("review_readonly_session".to_string());
    }
    let existing = store.get_grant_by_operation(&logical_operation_id)?;

    if mediation == "UNMEDIATED"
        && (explicit_decision.is_some() || payload.authorization_grant_id.is_some())
    {
        return Err(EffectError::InvalidInput(
            "UNMEDIATED observations cannot supply explicit_decision or authorization_grant_id"
                .to_string(),
        ));
    }

    if existing.is_none() && scopes.iter().any(|s| s == "grant_scope:persistent") {
        return Err(EffectError::InvalidGrant(
            "grant_scope:persistent can only be minted via A1/A2 WebAuthn approval resolution (`18 §3`)"
                .to_string(),
        ));
    }

    if existing.is_none()
        && (crate::approval::is_subagent_principal(caller_principal_id)
            || crate::approval::is_reviewer_readonly_principal(caller_principal_id))
        && (scopes
            .iter()
            .any(|s| s == "grant_scope:session" || s == "grant_scope:persistent")
            || effect_class.starts_with("provider.grant.")
            || effect_class == "mcp.client.grant")
    {
        return Err(EffectError::InvalidGrant(
            "subagent and reviewer principals may only receive `once` scope grants (`POL-03` / Wave2C4-P3)"
                .to_string(),
        ));
    }

    if existing.is_none()
        && scopes.iter().any(|s| s == "outside_mcp_write")
        && payload.authorization_grant_id.is_none()
        && explicit_decision == Some(ExplicitDecision::Allow)
    {
        return Err(EffectError::InvalidGrant(
            "outside_mcp_write requires a validated authorization_grant_id or prior REQUIRE_APPROVAL grant"
                .to_string(),
        ));
    }

    let effective_explicit_decision =
        match (explicit_decision, payload.authorization_grant_id.as_deref()) {
            (Some(ExplicitDecision::Deny), _) => Some(ExplicitDecision::Deny),
            (_, Some(raw_grant_id)) => {
                validate_authorization_grant(
                    store,
                    protocol_version,
                    fencing_epoch,
                    project_id,
                    effect_class,
                    exact_target,
                    input_digest,
                    &scopes,
                    caller_principal_id,
                    data_root,
                    raw_grant_id,
                )?;
                Some(ExplicitDecision::Allow)
            }
            (other, None) => other,
        };

    // T3 / 17 §4: once WebAuthn/TOTP approvals are enrolled, privileged / agent / standing-grant /
    // pending-proposal / policy-gated approvals MUST go through Core `approval.op` (`resolve`), not raw `explicit_decision: ALLOW`.
    if payload.authorization_grant_id.is_none()
        && effective_explicit_decision == Some(ExplicitDecision::Allow)
        && store.is_approval_enrollment_locked()?
    {
        let pending_existing_approval = existing
            .as_ref()
            .is_some_and(|e| e.decision == "REQUIRE_APPROVAL");
        let is_standing_grant_class =
            effect_class.starts_with("provider.grant.") || effect_class == "mcp.client.grant";
        let is_agent_or_mcp_principal = caller_principal_id.starts_with("agent:")
            || caller_principal_id.starts_with("claude:")
            || caller_principal_id.starts_with("codex:")
            || caller_principal_id.starts_with("acp:")
            || caller_principal_id.starts_with("mcp-client:")
            || crate::approval::is_subagent_principal(caller_principal_id)
            || crate::approval::is_reviewer_readonly_principal(caller_principal_id);
        let baseline_policy = load_project_policy(store, project_id)?;
        let baseline_requested_mode = if baseline_policy.has_explicit_store_entry {
            requested_mode
        } else {
            None
        };
        let baseline_decision = evaluate_policy_with_reviewer_floor_flag(
            &baseline_policy,
            &PolicyEvalInput {
                protocol_version,
                effect_class,
                exact_target,
                scopes: &scopes,
                requested_mode: baseline_requested_mode,
                explicit_decision: None,
                data_root,
            },
            skip_reviewer_readonly_floor,
        );
        let baseline_requires_approval =
            matches!(baseline_decision, PolicyDecision::RequireApproval { .. });
        let is_s4_outbox_bookkeeping = project_id == "zain-orchestration-outbox"
            && logical_operation_id.starts_with("s4-effect:")
            && exact_target.starts_with("thread:")
            && (matches!(
                effect_class,
                "continuation.fire" | "git.ref.update" | "git.commit" | "api.keyed"
            ) || effect_class.starts_with("read.outbox."));
        let is_lineage_bookkeeping = scopes.is_empty()
            && effect_class == "session.fork_lineage"
            && exact_target.starts_with("fork:");
        let is_host_bookkeeping = scopes.is_empty()
            && (matches!(effect_class, "runtime.request.respond" | "mcp.session.issue")
                || is_s4_outbox_bookkeeping);
        if pending_existing_approval
            || is_standing_grant_class
            || (is_agent_or_mcp_principal && !is_lineage_bookkeeping)
            || (baseline_requires_approval && !is_host_bookkeeping && !is_lineage_bookkeeping)
        {
            return Err(EffectError::InvalidGrant(
                "raw explicit_decision=ALLOW rejected while Core approvals are enrolled (`T3`): approve via Core approval challenge"
                    .to_string(),
            ));
        }
    }

    let resolved_plan = crate::plan_mode::resolve_and_evaluate_propose_with_plan_session(
        store,
        project_id,
        payload.mission_id.as_deref().unwrap_or(""),
        payload.plan_session_id.as_deref(),
        effect_class,
        exact_target,
        &scopes,
        plan_controls,
    )?;
    let effective_plan_session_id = resolved_plan.session_id.clone();

    // OPID-01 / 17 §6: check existing grant for logical_operation_id before evaluating or writing.
    if let Some(existing) = existing {
        let existing_scopes: Vec<String> =
            serde_json::from_str(&existing.scopes_json).unwrap_or_default();
        let existing_handles: Vec<String> =
            serde_json::from_str(&existing.secret_handles_json).unwrap_or_default();
        let existing_plan_session_id = store
            .get_event_payload_json(existing.created_seq)?
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|value| {
                value
                    .get("plan_session_id")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
            });
        if enforce_opid_conflict_guard
            && (existing.project_id != project_id
                || existing.effect_class != effect_class
                || existing.exact_target != exact_target
                || existing.input_digest != input_digest
                || existing.principal_id != caller_principal_id
                || existing.mediation != mediation
                || existing_scopes != scopes
                || existing_handles != handles
                || existing_plan_session_id.as_deref() != effective_plan_session_id.as_deref())
        {
            return Err(EffectError::OperationInputConflict {
                logical_operation_id,
            });
        }
        if !(existing.decision == "REQUIRE_APPROVAL" && effective_explicit_decision.is_some()) {
            if enforce_opid_conflict_guard
                && existing.explicit_decision.as_deref()
                    != effective_explicit_decision.map(ExplicitDecision::as_str)
            {
                return Err(EffectError::OperationInputConflict {
                    logical_operation_id,
                });
            }
            if existing.decision == "ALLOW"
                && let Some(PolicyDecision::Deny { reason, .. }) = &resolved_plan.decision
            {
                return Ok(EffectProposeResponsePayload {
                    decision: "DENY".to_string(),
                    grant_id: String::new(),
                    replay_class: existing.replay_class,
                    ledger_seq: existing.created_seq,
                    ledger_hash: existing.created_hash,
                    logical_operation_id: Some(existing.logical_operation_id),
                    policy_reason: Some(reason.clone()),
                    proposal_id: None,
                    core_mode: None,
                    observed_would_decide: None,
                });
            }
            let proposal_id = (existing.decision == "REQUIRE_APPROVAL").then(|| existing.grant_id.clone());
            return Ok(EffectProposeResponsePayload {
                decision: existing.decision,
                grant_id: if existing.grant_id.starts_with("nonallow-") {
                    String::new()
                } else {
                    existing.grant_id
                },
                replay_class: existing.replay_class,
                ledger_seq: existing.created_seq,
                ledger_hash: existing.created_hash,
                logical_operation_id: Some(existing.logical_operation_id),
                policy_reason: Some(existing.policy_reason),
                proposal_id,
                core_mode: None,
                observed_would_decide: None,
            });
        }
    }

    #[allow(unused_mut)]
    let mut response_core_mode: Option<String> = None;
    #[allow(unused_mut)]
    let mut response_observed_would_decide: Option<String> = None;

    let (decision_str, policy_reason, pre_grant_id) = if mediation == "UNMEDIATED" {
        (
            "OBSERVED",
            "unmediated_observation".to_string(),
            String::new(),
        )
    } else {
        let policy = load_project_policy(store, project_id)?;
        let base_decision = evaluate_policy_with_reviewer_floor_flag(
            &policy,
            &PolicyEvalInput {
                protocol_version,
                effect_class,
                exact_target,
                scopes: &scopes,
                requested_mode,
                explicit_decision: effective_explicit_decision,
                data_root,
            },
            skip_reviewer_readonly_floor,
        );
        let plan_decision = resolved_plan.decision;
        let base_denies = matches!(&base_decision, PolicyDecision::Deny { .. });
        let decision = if base_denies {
            base_decision
        } else if let Some(plan_dec) = plan_decision {
            plan_dec
        } else {
            base_decision
        };

        #[allow(unused_mut)]
        let (mut decision_str, mut policy_reason, hard_floor) = match &decision {
            PolicyDecision::Allow { reason } => ("ALLOW", reason.clone(), false),
            PolicyDecision::RequireApproval { reason } => {
                ("REQUIRE_APPROVAL", reason.clone(), false)
            }
            PolicyDecision::Deny { reason, rule_id } => {
                let is_floor = rule_id.as_deref().is_some_and(|id| id.starts_with("floor:"))
                    || effective_explicit_decision == Some(ExplicitDecision::Deny);
                ("DENY", reason.clone(), is_floor)
            }
        };

        #[cfg(debug_assertions)]
        if !hard_floor
            && decision_str != "ALLOW"
            && crate::core_mode::load_effective_core_mode(store, data_root)
                == crate::core_mode::CoreOperatingMode::Observe
        {
            response_core_mode = Some("OBSERVE".to_string());
            response_observed_would_decide = Some(decision_str.to_string());
            decision_str = "ALLOW";
            policy_reason = format!("observe_mode_dev_only: {policy_reason}");
        }
        #[cfg(not(debug_assertions))]
        let _ = hard_floor;

        // Deterministic grant id on ALLOW (empty on non-ALLOW so callers cannot dispatch).
        let pre_grant_id = if decision_str == "ALLOW" {
            compute_allow_grant_id(&logical_operation_id, project_id, input_digest)
        } else {
            String::new()
        };
        (decision_str, policy_reason, pre_grant_id)
    };

    let replay_class = ReplayClass::classify(effect_class);
    let ts_ms = now_millis();
    let expires_at_ms = payload.ttl_ms.map(|ttl| ts_ms.saturating_add(ttl));
    let principal_id = caller_principal_id;
    let mission_id = payload.mission_id.as_deref().unwrap_or("");
    let approval_level_tag = if store.has_enrolled_approval_credentials()? {
        store
            .get_approval_config()?
            .map(|c| c.active_level)
            .unwrap_or_else(|| "A2".to_string())
    } else {
        "UNENROLLED".to_string()
    };

    let event_payload = serde_json::json!({
        "logical_operation_id": logical_operation_id,
        "effect_class": effect_class,
        "exact_target": exact_target,
        "input_digest": input_digest,
        "principal_id": principal_id,
        "mission_id": mission_id,
        "attempt_id": payload.attempt_id,
        "mediation": mediation,
        "scopes": scopes,
        "secret_handles": handles,
        "permission_mode": requested_mode.map(PermissionMode::as_str),
        "explicit_decision": effective_explicit_decision.map(ExplicitDecision::as_str),
        "authorization_grant_id": payload.authorization_grant_id,
        "decision": decision_str,
        "grant_id": pre_grant_id,
        "replay_class": replay_class.as_str(),
        "policy_reason": policy_reason,
        "fencing_epoch": fencing_epoch.get(),
        "expires_at_ms": expires_at_ms,
        "approval_level": approval_level_tag,
        "core_mode": response_core_mode,
        "observed_would_decide": response_observed_would_decide,
        "plan_session_id": effective_plan_session_id,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "effect.propose",
        project_id,
        &logical_operation_id,
        principal_wire,
        event_payload,
        ts_ms,
    )?;

    let proposal_id = (decision_str == "REQUIRE_APPROVAL").then(|| format!("nonallow-{ledger_seq}"));
    Ok(EffectProposeResponsePayload {
        decision: decision_str.to_string(),
        grant_id: pre_grant_id,
        replay_class: replay_class.as_str().to_string(),
        ledger_seq,
        ledger_hash,
        logical_operation_id: Some(logical_operation_id),
        policy_reason: Some(policy_reason),
        proposal_id,
        core_mode: response_core_mode,
        observed_would_decide: response_observed_would_decide,
    })
}

fn revalidate_grant_against_policy(
    store: &LedgerStore,
    protocol_version: ProtocolVersion,
    project_id: &str,
    data_root: Option<&Path>,
    grant: &StoredGrant,
) -> Result<PolicyDecision, EffectError> {
    let current_policy = load_project_policy(store, project_id)?;
    let scopes: Vec<String> = serde_json::from_str(&grant.scopes_json).unwrap_or_default();
    let explicit = grant
        .explicit_decision
        .as_deref()
        .and_then(|s| ExplicitDecision::parse(s).ok());
    let grant_event_json = store
        .get_event_payload_json(grant.created_seq)?
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let grant_requested_mode = grant_event_json
        .as_ref()
        .and_then(|value| {
            value
                .get("permission_mode")
                .and_then(|v| v.as_str())
                .and_then(PermissionMode::parse)
        });
    let grant_plan_session_id = grant_event_json.as_ref().and_then(|value| {
        value
            .get("plan_session_id")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
    });
    if let Some(underlying) = grant.effect_class.strip_prefix("provider.grant.") {
        let underlying_decision = evaluate_policy(
            &current_policy,
            &PolicyEvalInput {
                protocol_version,
                effect_class: underlying,
                exact_target: &grant.exact_target,
                scopes: &scopes,
                requested_mode: grant_requested_mode,
                explicit_decision: None,
                data_root,
            },
        );
        if matches!(underlying_decision, PolicyDecision::Deny { .. }) {
            return Ok(underlying_decision);
        }
    }
    let base_reval = evaluate_policy(
        &current_policy,
        &PolicyEvalInput {
            protocol_version,
            effect_class: &grant.effect_class,
            exact_target: &grant.exact_target,
            scopes: &scopes,
            requested_mode: grant_requested_mode,
            explicit_decision: explicit,
            data_root,
        },
    );
    if matches!(&base_reval, PolicyDecision::Deny { .. }) {
        return Ok(base_reval);
    }
    let plan_reval = crate::plan_mode::resolve_and_evaluate_propose_with_plan_session(
        store,
        project_id,
        &grant.mission_id,
        grant_plan_session_id.as_deref(),
        &grant.effect_class,
        &grant.exact_target,
        &scopes,
        crate::plan_mode::PlanReadonlyMutationControls::STRICT,
    )?;
    Ok(plan_reval.decision.unwrap_or(base_reval))
}

#[allow(clippy::too_many_arguments)]
fn validate_authorization_grant(
    store: &LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    project_id: &str,
    effect_class: &str,
    exact_target: &str,
    input_digest: &str,
    child_scopes: &[String],
    caller_principal_id: &str,
    data_root: Option<&Path>,
    raw_grant_id: &str,
) -> Result<(), EffectError> {
    let auth_grant_id = require_nonempty("authorization_grant_id", raw_grant_id)?;
    let auth_grant = store.get_grant_by_id(auth_grant_id)?.ok_or_else(|| {
        EffectError::InvalidGrant(format!("unknown authorization_grant_id `{auth_grant_id}`"))
    })?;
    if auth_grant.mediation != "MEDIATED" {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` mediation is `{}`, not MEDIATED",
            auth_grant.mediation
        )));
    }
    if store.is_seq_tombstoned(auth_grant.created_seq)? {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` has been tombstoned"
        )));
    }
    let revoked_up_to = store
        .get_approval_config()?
        .map(|c| c.revoked_grants_up_to_seq)
        .unwrap_or(0);
    if auth_grant.revoked || auth_grant.created_seq <= revoked_up_to {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` has been revoked (`APR-04`)"
        )));
    }
    if auth_grant.decision != "ALLOW" {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` decision is `{}`, not ALLOW",
            auth_grant.decision
        )));
    }
    if auth_grant.project_id != project_id {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` does not belong to project `{project_id}`"
        )));
    }
    if let Some(expires) = auth_grant.expires_at_ms
        && now_millis() > expires
    {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` expired"
        )));
    }

    let parent_scopes: Vec<String> =
        serde_json::from_str(&auth_grant.scopes_json).unwrap_or_default();
    let is_persistent_grant = parent_scopes.iter().any(|s| s == "grant_scope:persistent");

    let persistent_provider_session_matches = |grant_principal: &str, caller_principal: &str| {
        if crate::approval::is_subagent_principal(caller_principal)
            || crate::approval::is_reviewer_readonly_principal(caller_principal)
        {
            return false;
        }
        if grant_principal == "*" {
            return true;
        }
        ["claude:session:", "codex:session:", "acp:session:"]
            .iter()
            .any(|prefix| {
                grant_principal.starts_with(prefix) && caller_principal.starts_with(prefix)
            })
    };

    let is_scoped_mcp_grant = auth_grant.effect_class == "mcp.client.grant"
        && auth_grant.explicit_decision.as_deref() == Some("ALLOW")
        && !crate::approval::is_subagent_principal(caller_principal_id)
        && !crate::approval::is_reviewer_readonly_principal(caller_principal_id)
        && caller_principal_id
            .strip_prefix("mcp-client:")
            .is_some_and(|session_id| {
                !session_id.is_empty()
                    && auth_grant.exact_target
                        == format!("{session_id}:{effect_class}:{exact_target}")
            });
    let is_scoped_provider_grant = auth_grant.effect_class
        == format!("provider.grant.{effect_class}")
        && auth_grant.exact_target == exact_target
        && (auth_grant.principal_id == caller_principal_id
            || (is_persistent_grant
                && persistent_provider_session_matches(
                    &auth_grant.principal_id,
                    caller_principal_id,
                )));
    if (is_scoped_provider_grant || is_scoped_mcp_grant)
        && !is_persistent_grant
        && auth_grant.fencing_epoch != fencing_epoch.get()
    {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` fencing_epoch {} is stale (current {})",
            auth_grant.fencing_epoch,
            fencing_epoch.get()
        )));
    }
    let is_direct_op_grant = auth_grant.effect_class == effect_class
        && auth_grant.exact_target == exact_target
        && auth_grant.principal_id == caller_principal_id
        && auth_grant.input_digest == input_digest
        && auth_grant.dispatched_count == 0
        && auth_grant.consumed_child_count == 0;
    if !is_scoped_mcp_grant && !is_scoped_provider_grant && !is_direct_op_grant {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` is not bound to caller `{caller_principal_id}` target `{effect_class}:{exact_target}`"
        )));
    }

    // Wave 2B-2b P2 #2 + Wave 2C-2 P2-1: mandatory and project extra critical scopes on child
    // proposal must be explicitly covered by parent grant.
    let current_policy = load_project_policy(store, project_id)?;
    for child_scope in child_scopes {
        if current_policy
            .critical_scopes
            .iter()
            .any(|cs| cs == child_scope)
        {
            if is_scoped_mcp_grant && child_scope == "outside_mcp_write" {
                continue;
            }
            if !parent_scopes.iter().any(|p| p == child_scope) {
                return Err(EffectError::InvalidGrant(format!(
                    "authorization_grant_id `{auth_grant_id}` does not cover critical scope `{child_scope}`"
                )));
            }
        }
    }

    if let PolicyDecision::Deny { reason, .. } | PolicyDecision::RequireApproval { reason } =
        revalidate_grant_against_policy(
            store,
            protocol_version,
            project_id,
            data_root,
            &auth_grant,
        )?
    {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` no longer permitted by policy: {reason}"
        )));
    }

    if is_scoped_provider_grant
        && let Some(stored_policy) = store.get_project_policy(project_id)?
        && stored_policy.updated_seq > auth_grant.created_seq
    {
        return Err(EffectError::InvalidGrant(format!(
            "authorization_grant_id `{auth_grant_id}` invalidated by subsequent policy update (seq {} > {})",
            stored_policy.updated_seq, auth_grant.created_seq
        )));
    }

    Ok(())
}

pub fn dispatch_effect(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectDispatchRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
) -> Result<EffectDispatchResponsePayload, EffectError> {
    dispatch_effect_impl(
        store,
        protocol_version,
        fencing_epoch,
        payload,
        principal_wire,
        data_root,
        true,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn dispatch_effect_impl(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &EffectDispatchRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    enforce_grant_guard: bool,
    enforce_policy_revalidation: bool,
) -> Result<EffectDispatchResponsePayload, EffectError> {
    let grant_id = require_nonempty("grant_id", &payload.grant_id)?;
    let execution_identity = require_nonempty("execution_identity", &payload.execution_identity)?;
    let project_id = require_nonempty("project_id", &payload.project_id)?;

    validate_no_raw_secrets(&[("execution_identity", execution_identity)], &[])?;

    // EFF-01: must match a stored ALLOW grant for this project that has not yet been dispatched.
    let grant = store
        .get_grant_by_id(grant_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown grant_id `{grant_id}`")))?;

    if grant.project_id != project_id {
        return Err(EffectError::InvalidGrant(format!(
            "grant `{grant_id}` does not belong to project `{project_id}`"
        )));
    }
    if enforce_grant_guard {
        let revoked_up_to = store
            .get_approval_config()?
            .map(|c| c.revoked_grants_up_to_seq)
            .unwrap_or(0);
        if grant.revoked || grant.created_seq <= revoked_up_to {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` has been revoked (`APR-04`)"
            )));
        }
        if grant.effect_class.starts_with("provider.grant.") || grant.effect_class == "mcp.client.grant"
        {
            return Err(EffectError::InvalidGrant(format!(
                "standing authorization grant `{grant_id}` (`{}`) cannot be directly dispatched (`P1-6`)",
                grant.effect_class
            )));
        }
        if grant.fencing_epoch != fencing_epoch.get() {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` belongs to stale fencing_epoch {} (current {}) (`PEM-GEN-03`)",
                grant.fencing_epoch,
                fencing_epoch.get()
            )));
        }
        if let Some(expected_op) = payload
            .expected_logical_operation_id
            .as_deref()
            .filter(|s| !s.is_empty())
            && grant.logical_operation_id != expected_op
        {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` logical_operation_id does not match caller operation"
            )));
        }
        if let Some(expected_class) = payload
            .expected_effect_class
            .as_deref()
            .filter(|s| !s.is_empty())
            && grant.effect_class != expected_class
        {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` effect_class `{}` does not match `{expected_class}`",
                grant.effect_class
            )));
        }
        if let Some(expected_target) = payload
            .expected_exact_target
            .as_deref()
            .filter(|s| !s.is_empty())
            && grant.exact_target != expected_target
        {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` exact_target does not match caller operation"
            )));
        }
        if let Some(expected_digest) = payload
            .expected_input_digest
            .as_deref()
            .filter(|s| !s.is_empty())
            && grant.input_digest != expected_digest
        {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` input_digest does not match caller operation"
            )));
        }
        if grant.decision != "ALLOW" {
            return Err(EffectError::InvalidGrant(format!(
                "grant `{grant_id}` decision is `{}`, not ALLOW",
                grant.decision
            )));
        }
        if grant.dispatched_count > 0 || grant.consumed_child_count > 0 {
            return Err(EffectError::InvalidDispatch(format!(
                "grant `{grant_id}` has already been dispatched or consumed"
            )));
        }
    }

    let now = now_millis();
    if let Some(expires) = grant.expires_at_ms
        && now > expires
    {
        return Err(EffectError::InvalidGrant(format!(
            "grant `{grant_id}` expired"
        )));
    }

    // T13: revalidate against current project policy before emitting dispatch_id.
    if enforce_policy_revalidation {
        let revalidated = revalidate_grant_against_policy(
            store,
            protocol_version,
            project_id,
            data_root,
            &grant,
        )?;
        if !matches!(revalidated, PolicyDecision::Allow { .. }) {
            let reason = match revalidated {
                PolicyDecision::Deny { reason, .. } => reason,
                PolicyDecision::RequireApproval { reason } => reason,
                PolicyDecision::Allow { .. } => unreachable!(),
            };
            let deny_payload = serde_json::json!({
                "grant_id": grant_id,
                "execution_identity": execution_identity,
                "reason": reason,
            })
            .to_string();
            let _ = store.append_event(
                "effect.dispatch_denied",
                project_id,
                grant_id,
                principal_wire,
                deny_payload,
                now,
            );
            return Err(EffectError::PolicyDenied(format!(
                "dispatch-time policy revalidation refused grant `{grant_id}`: {reason}"
            )));
        }
    }

    let mut h = Sha256::new();
    h.update(b"zain-dispatch-v1\0");
    h.update(grant_id.as_bytes());
    h.update(b"\0");
    h.update(execution_identity.as_bytes());
    h.update(b"\0");
    h.update(fencing_epoch.get().to_be_bytes());
    let dig = h.finalize();
    let mut hex = String::with_capacity(24);
    for b in &dig[..12] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    let dispatch_id = format!("dispatch-{hex}");

    let event_payload = serde_json::json!({
        "dispatch_id": dispatch_id,
        "grant_id": grant.grant_id,
        "logical_operation_id": grant.logical_operation_id,
        "effect_class": grant.effect_class,
        "exact_target": grant.exact_target,
        "input_digest": grant.input_digest,
        "execution_identity": execution_identity,
        "replay_class": grant.replay_class,
        "fencing_epoch": fencing_epoch.get(),
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "effect.dispatch",
        project_id,
        &grant.grant_id,
        principal_wire,
        event_payload,
        now,
    )?;

    Ok(EffectDispatchResponsePayload {
        dispatch_id,
        ledger_seq,
        ledger_hash,
    })
}

pub fn report_effect(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    payload: &EffectReportRequestPayload,
    principal_wire: &str,
) -> Result<EffectReportResponsePayload, EffectError> {
    let dispatch_id = require_nonempty("dispatch_id", &payload.dispatch_id)?;
    let project_id = require_nonempty("project_id", &payload.project_id)?;
    let outcome = ExecutionOutcome::parse(&payload.outcome).map_err(EffectError::InvalidInput)?;
    let content_obs = match payload.content_observation.as_deref() {
        Some(raw) => ContentObservation::parse(raw).map_err(EffectError::InvalidInput)?,
        None => ContentObservation::NotObserved,
    };

    if let Some(digest) = &payload.postcondition_digest {
        validate_no_raw_secrets(&[("postcondition_digest", digest)], &[])?;
    }
    if let Some(ctx_id) = &payload.context_id {
        validate_no_raw_secrets(&[("context_id", ctx_id)], &[])?;
    }
    let mut normalized_mutations = Vec::with_capacity(payload.tree_mutations.len());
    for mutation in &payload.tree_mutations {
        let rel = crate::coverage::normalize_tree_relative_path(&mutation.relative_path)?;
        validate_no_raw_secrets(&[("tree_mutation.relative_path", &rel)], &[])?;
        match mutation.kind.as_str() {
            "write" => {
                let sha = mutation.content_sha256.as_deref().ok_or_else(|| {
                    EffectError::InvalidInput(format!(
                        "write tree_mutation for `{rel}` requires `content_sha256`"
                    ))
                })?;
                validate_no_raw_secrets(&[("tree_mutation.content_sha256", sha)], &[])?;
                normalized_mutations.push(zain_contracts::MediatedTreeMutationWire {
                    relative_path: rel,
                    kind: "write".to_string(),
                    mode: Some(
                        mutation
                            .mode
                            .as_deref()
                            .filter(|m| !m.trim().is_empty())
                            .unwrap_or("100644")
                            .to_string(),
                    ),
                    content_sha256: Some(sha.to_ascii_lowercase()),
                });
            }
            "delete" => {
                normalized_mutations.push(zain_contracts::MediatedTreeMutationWire {
                    relative_path: rel,
                    kind: "delete".to_string(),
                    mode: None,
                    content_sha256: None,
                });
            }
            other => {
                return Err(EffectError::InvalidInput(format!(
                    "unknown tree_mutation kind `{other}`"
                )));
            }
        }
    }

    let dispatch = store.get_dispatch(dispatch_id)?.ok_or_else(|| {
        EffectError::InvalidDispatch(format!("unknown dispatch_id `{dispatch_id}`"))
    })?;
    if dispatch.project_id != project_id {
        return Err(EffectError::InvalidDispatch(format!(
            "dispatch `{dispatch_id}` does not belong to project `{project_id}`"
        )));
    }
    if !normalized_mutations.is_empty() {
        let fs_mutation_class = matches!(
            dispatch.effect_class.as_str(),
            "fs.write"
                | "fs.edit"
                | "fs.mkdir"
                | "fs.move"
                | "fs.delete"
                | "fs.delete.bulk"
                | "acp.fs.write"
        );
        if !fs_mutation_class {
            return Err(EffectError::InvalidInput(format!(
                "tree_mutations not permitted for effect_class `{}`",
                dispatch.effect_class
            )));
        }
        if dispatch.effect_class != "fs.delete.bulk" {
            for m in &normalized_mutations {
                if !exact_target_allows_relative_path(&dispatch.exact_target, &m.relative_path) {
                    return Err(EffectError::InvalidInput(format!(
                        "tree_mutation `{}` does not match dispatched exact_target `{}`",
                        m.relative_path, dispatch.exact_target
                    )));
                }
            }
        }
    }
    if dispatch.reported_seq.is_some() {
        return Err(EffectError::InvalidDispatch(format!(
            "dispatch `{dispatch_id}` is already reported"
        )));
    }
    if crate::reconcile_contracts::is_opaque_never_class(&dispatch.effect_class)
        && outcome != ExecutionOutcome::Unknown
    {
        return Err(EffectError::InvalidInput(format!(
            "opaque effect class `{}` cannot report outcome `{}`; must remain UNKNOWN",
            dispatch.effect_class,
            outcome.canonical_str()
        )));
    }

    let replay_class = ReplayClass::parse(&dispatch.replay_class);
    let retry_safety = compute_retry_safety(replay_class, outcome);
    let stored_outcome = outcome.canonical_str();

    let mut event_obj = serde_json::json!({
        "dispatch_id": dispatch_id,
        "logical_operation_id": dispatch.logical_operation_id,
        "outcome": stored_outcome,
        "content_observation": content_obs.as_str(),
        "retry_safety": retry_safety,
        "postcondition_digest": payload.postcondition_digest,
    });
    if !normalized_mutations.is_empty()
        && let Some(map) = event_obj.as_object_mut()
    {
        map.insert(
            "tree_mutations".to_string(),
            serde_json::to_value(&normalized_mutations).unwrap_or(serde_json::Value::Null),
        );
    }
    if let Some(ctx_id) = payload
        .context_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(map) = event_obj.as_object_mut()
    {
        map.insert(
            "context_id".to_string(),
            serde_json::Value::String(ctx_id.to_string()),
        );
    }
    let event_payload = event_obj.to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "effect.report",
        project_id,
        dispatch_id,
        principal_wire,
        event_payload,
        now_millis(),
    )?;

    let wire_outcome = if protocol_version == ProtocolVersion::V1 {
        payload.outcome.clone()
    } else {
        stored_outcome.to_string()
    };

    Ok(EffectReportResponsePayload {
        outcome: wire_outcome,
        ledger_seq,
        ledger_hash,
        content_observation: Some(content_obs.as_str().to_string()),
    })
}

pub fn list_open_dispatches(
    store: &LedgerStore,
    payload: &OpenDispatchesRequestPayload,
) -> Result<OpenDispatchesResponsePayload, EffectError> {
    let filter_project = payload
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let rows = store.list_open_dispatches(filter_project)?;
    let dispatches = rows.into_iter().map(dispatch_to_wire).collect();
    Ok(OpenDispatchesResponsePayload { dispatches })
}

fn dispatch_to_wire(row: StoredDispatch) -> OpenDispatchWire {
    OpenDispatchWire {
        dispatch_id: row.dispatch_id,
        grant_id: row.grant_id,
        logical_operation_id: row.logical_operation_id,
        project_id: row.project_id,
        effect_class: row.effect_class,
        exact_target: row.exact_target,
        input_digest: row.input_digest,
        execution_identity: row.execution_identity,
        replay_class: row.replay_class,
        fencing_epoch: row.fencing_epoch,
    }
}

/// `17 §1` R-1 / R-2 / R-3 + crash recovery reconciliation.
pub fn reconcile_effects(
    store: &mut LedgerStore,
    payload: &EffectReconcileRequestPayload,
    principal_wire: &str,
) -> Result<EffectReconcileResponsePayload, EffectError> {
    reconcile_effects_with_controls(
        store,
        payload,
        principal_wire,
        crate::reconcile_contracts::ReconcileMutationControls::STRICT,
    )
}

/// Internal/test reconciliation entry point allowing mutation control checks (`W6`, `PH-02`).
pub fn reconcile_effects_with_controls(
    store: &mut LedgerStore,
    payload: &EffectReconcileRequestPayload,
    principal_wire: &str,
    controls: crate::reconcile_contracts::ReconcileMutationControls,
) -> Result<EffectReconcileResponsePayload, EffectError> {
    if let Some(digest) = &payload.postcondition_digest {
        validate_no_raw_secrets(&[("postcondition_digest", digest)], &[])?;
    }
    if let Some(ev) = &payload.evidence {
        let mut fields: Vec<(&str, &str)> = Vec::new();
        for (name, opt) in [
            (
                "recorded_staged_object_id",
                ev.recorded_staged_object_id.as_deref(),
            ),
            (
                "recorded_preimage_object_id",
                ev.recorded_preimage_object_id.as_deref(),
            ),
            (
                "current_target_object_id",
                ev.current_target_object_id.as_deref(),
            ),
            ("expected_old_oid", ev.expected_old_oid.as_deref()),
            ("expected_new_oid", ev.expected_new_oid.as_deref()),
            ("current_ref_oid", ev.current_ref_oid.as_deref()),
            ("remote_ref_oid", ev.remote_ref_oid.as_deref()),
            ("pinned_head_sha", ev.pinned_head_sha.as_deref()),
            ("current_pr_head_sha", ev.current_pr_head_sha.as_deref()),
            (
                "idempotency_key_result",
                ev.idempotency_key_result.as_deref(),
            ),
        ] {
            if let Some(val) = opt {
                fields.push((name, val));
            }
        }
        validate_no_raw_secrets(&fields, &[])?;
    }
    let content_obs = match payload.content_observation.as_deref() {
        Some(raw) => ContentObservation::parse(raw).map_err(EffectError::InvalidInput)?,
        None => ContentObservation::NotObserved,
    };
    let ts = now_millis();

    match payload.mode.as_str() {
        "process_loss" => {
            let filter_project = payload
                .project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let open = store.list_open_dispatches(filter_project)?;
            let mut reconciled = Vec::with_capacity(open.len());
            for row in open {
                let replay_class = ReplayClass::parse(&row.replay_class);
                let retry_safety = compute_retry_safety(replay_class, ExecutionOutcome::Unknown);
                let event_payload = serde_json::json!({
                    "dispatch_id": row.dispatch_id,
                    "logical_operation_id": row.logical_operation_id,
                    "outcome": ExecutionOutcome::Unknown.canonical_str(),
                    "content_observation": ContentObservation::NotObserved.as_str(),
                    "retry_safety": retry_safety,
                    "reason": "process_loss_reconcile",
                })
                .to_string();
                let (ledger_seq, ledger_hash) = store.append_event(
                    "effect.reconcile",
                    &row.project_id,
                    &row.dispatch_id,
                    principal_wire,
                    event_payload,
                    ts,
                )?;
                reconciled.push(ReconciledDispatchOutcomeWire {
                    dispatch_id: row.dispatch_id,
                    logical_operation_id: row.logical_operation_id,
                    effect_class: row.effect_class,
                    replay_class: row.replay_class,
                    outcome: ExecutionOutcome::Unknown.canonical_str().to_string(),
                    content_observation: ContentObservation::NotObserved.as_str().to_string(),
                    retry_safety: retry_safety.to_string(),
                    ledger_seq,
                    ledger_hash,
                });
            }
            Ok(EffectReconcileResponsePayload { reconciled })
        }
        "observation" => {
            let dispatch_id = payload
                .dispatch_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    EffectError::InvalidInput(
                        "observation reconcile requires `dispatch_id`".to_string(),
                    )
                })?;
            let dispatch = store.get_dispatch(dispatch_id)?.ok_or_else(|| {
                EffectError::InvalidDispatch(format!("unknown dispatch_id `{dispatch_id}`"))
            })?;
            if dispatch.reported_seq.is_some() && dispatch.outcome.as_deref() != Some("UNKNOWN") {
                return Err(EffectError::InvalidDispatch(format!(
                    "dispatch `{dispatch_id}` is already reconciled/reported"
                )));
            }
            let replay_class = ReplayClass::parse(&dispatch.replay_class);
            // 17 §1 R-1..R-3: ALL observation reconciliation routes strictly through C-26 contracts.
            let default_ev = zain_contracts::ReconcileObservationEvidenceWire::default();
            let evidence = payload.evidence.as_ref().unwrap_or(&default_ev);
            let evaluated = crate::reconcile_contracts::evaluate_reconciliation_contract_with_controls(
                &dispatch.effect_class,
                replay_class,
                evidence,
                content_obs,
                controls,
            );
            let (outcome, effective_content_obs, retry_safety) = (
                evaluated.outcome,
                evaluated.content_observation,
                evaluated.retry_safety,
            );
            let event_payload = serde_json::json!({
                "dispatch_id": dispatch_id,
                "logical_operation_id": dispatch.logical_operation_id,
                "outcome": outcome.canonical_str(),
                "content_observation": effective_content_obs.as_str(),
                "retry_safety": retry_safety,
                "postcondition_digest": payload.postcondition_digest,
            })
            .to_string();
            let (ledger_seq, ledger_hash) = store.append_event(
                "effect.reconcile",
                &dispatch.project_id,
                dispatch_id,
                principal_wire,
                event_payload,
                ts,
            )?;
            Ok(EffectReconcileResponsePayload {
                reconciled: vec![ReconciledDispatchOutcomeWire {
                    dispatch_id: dispatch.dispatch_id,
                    logical_operation_id: dispatch.logical_operation_id,
                    effect_class: dispatch.effect_class,
                    replay_class: dispatch.replay_class,
                    outcome: outcome.canonical_str().to_string(),
                    content_observation: effective_content_obs.as_str().to_string(),
                    retry_safety: retry_safety.to_string(),
                    ledger_seq,
                    ledger_hash,
                }],
            })
        }
        other => Err(EffectError::InvalidInput(format!(
            "unknown reconcile mode `{other}`"
        ))),
    }
}

fn derive_grant_scope(grant: &StoredGrant) -> &'static str {
    let scopes: Vec<String> = serde_json::from_str(&grant.scopes_json).unwrap_or_default();
    if scopes.iter().any(|s| s == "grant_scope:persistent") {
        "persistent"
    } else if scopes.iter().any(|s| s == "grant_scope:session")
        || grant.effect_class.starts_with("provider.grant.")
        || grant.effect_class == "mcp.client.grant"
    {
        "session"
    } else {
        "once"
    }
}

fn summarize_grant(grant: StoredGrant, approval_level: Option<String>) -> GrantSummaryWire {
    let scope = derive_grant_scope(&grant).to_string();
    GrantSummaryWire {
        grant_id: grant.grant_id,
        logical_operation_id: grant.logical_operation_id,
        project_id: grant.project_id,
        effect_class: grant.effect_class,
        exact_target: grant.exact_target,
        principal_id: grant.principal_id,
        mission_id: grant.mission_id,
        scope,
        approval_level,
        fencing_epoch: grant.fencing_epoch,
        expires_at_ms: grant.expires_at_ms,
        dispatched_count: grant.dispatched_count,
        consumed_child_count: grant.consumed_child_count,
        revoked: grant.revoked,
        created_seq: grant.created_seq,
    }
}

pub fn list_grants(
    store: &LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &GrantListRequestPayload,
) -> Result<GrantListResponsePayload, EffectError> {
    let project_filter = payload
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let scope_filter = match payload
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            if !matches!(raw, "once" | "session" | "persistent") {
                return Err(EffectError::InvalidInput(format!(
                    "unknown grant scope filter `{raw}`"
                )));
            }
            Some(raw)
        }
        None => None,
    };
    let include_revoked = payload.include_revoked.unwrap_or(false);
    let rows = store.list_grants_with_level(project_filter, include_revoked)?;
    let grants = rows
        .into_iter()
        .filter(|(g, _)| g.decision == "ALLOW")
        .map(|(g, level)| summarize_grant(g, level))
        .filter(|summary| scope_filter.is_none_or(|s| summary.scope == s))
        .collect();
    Ok(GrantListResponsePayload {
        grants,
        fencing_epoch: fencing_epoch.get(),
    })
}

pub fn revoke_grants(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &GrantRevokeRequestPayload,
    principal_wire: &str,
) -> Result<GrantRevokeResponsePayload, EffectError> {
    let project_filter = payload
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let grant_filter = payload
        .grant_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let principal_filter = payload
        .principal_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let reason = payload
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut secret_checks = Vec::new();
    if let Some(p) = project_filter {
        secret_checks.push(("project_id", p));
    }
    if let Some(g) = grant_filter {
        secret_checks.push(("grant_id", g));
    }
    if let Some(pr) = principal_filter {
        secret_checks.push(("principal_id", pr));
    }
    if let Some(r) = reason {
        secret_checks.push(("reason", r));
    }
    validate_no_raw_secrets(&secret_checks, &[])?;

    if grant_filter.is_none() && principal_filter.is_none() {
        return Err(EffectError::InvalidInput(
            "grant.revoke requires grant_id or principal_id".to_string(),
        ));
    }

    let rows = store.list_grants_with_level(project_filter, false)?;
    let mut matched_ids = BTreeSet::new();
    let mut all_active_by_id = std::collections::HashMap::new();
    for (g, level) in rows {
        if g.decision != "ALLOW" || g.revoked {
            continue;
        }
        let matches_grant = grant_filter.is_none_or(|fid| g.grant_id == fid);
        let matches_principal = principal_filter.is_none_or(|pid| g.principal_id == pid);
        if matches_grant && matches_principal {
            matched_ids.insert(g.grant_id.clone());
        }
        all_active_by_id.insert(g.grant_id.clone(), (g, level));
    }

    if matched_ids.is_empty() {
        return Ok(GrantRevokeResponsePayload {
            revoked_grants: Vec::new(),
            ledger_seq: None,
            ledger_hash: None,
            fencing_epoch: fencing_epoch.get(),
        });
    }

    let direct_ids: Vec<String> = matched_ids.iter().cloned().collect();
    for child_id in store.list_active_child_grant_ids_by_parents(&direct_ids)? {
        matched_ids.insert(child_id);
    }

    let revoked_ids: Vec<String> = matched_ids.into_iter().collect();
    let event_project_id = project_filter
        .or_else(|| {
            revoked_ids
                .first()
                .and_then(|id| all_active_by_id.get(id))
                .map(|(g, _)| g.project_id.as_str())
        })
        .unwrap_or("_core");
    let subject_id = grant_filter.or(principal_filter).unwrap_or("grant.revoke");
    let event_payload = serde_json::json!({
        "revoked_grant_ids": revoked_ids,
        "grant_id": grant_filter,
        "principal_id": principal_filter,
        "reason": reason.unwrap_or("revoked_by_user"),
        "fencing_epoch": fencing_epoch.get(),
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "grant.revoked",
        event_project_id,
        subject_id,
        principal_wire,
        event_payload,
        now_millis(),
    )?;

    let mut revoked_grants = Vec::with_capacity(revoked_ids.len());
    for id in &revoked_ids {
        if let Some((mut g, level)) = all_active_by_id.remove(id) {
            g.revoked = true;
            revoked_grants.push(summarize_grant(g, level));
        } else if let Some(mut refreshed) = store.get_grant_by_id(id)? {
            refreshed.revoked = true;
            revoked_grants.push(summarize_grant(refreshed, None));
        }
    }

    Ok(GrantRevokeResponsePayload {
        revoked_grants,
        ledger_seq: Some(ledger_seq),
        ledger_hash: Some(ledger_hash),
        fencing_epoch: fencing_epoch.get(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "zain-effect-unit-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn set_mode(store: &mut LedgerStore, project_id: &str, mode: &str) {
        set_project_policy(
            store,
            &PolicySetRequestPayload {
                project_id: project_id.to_string(),
                mode: mode.to_string(),
                rules: vec![],
                extra_critical_scopes: vec![],
            },
            "desktop_host",
        )
        .expect("set_project_policy");
    }

    fn base_propose(op_id: &str, target: &str) -> EffectProposeRequestPayload {
        EffectProposeRequestPayload {
            logical_operation_id: op_id.to_string(),
            effect_class: "acp.fs.write".to_string(),
            exact_target: target.to_string(),
            input_digest: "sha256:1111".to_string(),
            project_id: "proj-unit".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn t6_mutation_control_secret_guard_and_aiza_precision() {
        let dir = temp_dir("t6");
        let mut store = LedgerStore::open(&dir).expect("open ledger");
        set_mode(&mut store, "proj-unit", "auto");
        let epoch = FencingEpoch::new(1);

        let safe = base_propose("op-faiza", "src/faiza.ts");
        let ok = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &safe,
            "desktop_host",
            Some(&dir),
        )
        .expect("legitimate filename faiza.ts must not false-positive");
        assert_eq!(ok.decision, "ALLOW");

        let mut leaky = base_propose("op-secret-mission", "src/main.ts");
        leaky.mission_id = Some("AIzaSyDaB1234567890abcdefg".to_string());
        let blocked = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &leaky,
            "desktop_host",
            Some(&dir),
        )
        .expect_err("raw secret in mission_id must be rejected");
        assert!(matches!(blocked, EffectError::SecretBoundaryViolation(_)));

        let bypassed = propose_effect_impl(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &leaky,
            "desktop_host",
            Some(&dir),
            false,
            true,
            false,
            crate::plan_mode::PlanReadonlyMutationControls::STRICT,
        )
        .expect("mutation control: disabling secret guard allows raw secret write");
        assert_eq!(bypassed.decision, "ALLOW");

        // Explicit redaction placeholders remain valid in sanitized proposals, while raw/partial values reject.
        for (idx, redacted_target) in [
            "API_KEY=[REDACTED] echo ok",
            "Authorization: Bearer [REDACTED]",
            "https://alice:[REDACTED]@api.example.com/hook",
        ]
        .into_iter()
        .enumerate()
        {
            let op_id = format!("op-redacted-ok-{idx}");
            let redacted_req = base_propose(&op_id, redacted_target);
            let res = propose_effect(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &redacted_req,
                "desktop_host",
                Some(&dir),
            )
            .expect("explicit redacted placeholder should pass secret boundary");
            assert_eq!(res.decision, "ALLOW");
        }
        for (idx, unredacted_target) in [
            "API_KEY=[REDACTED] API_KEY=live_secret",
            "API_KEY=[REDACTED]leaked",
            "Bearer rawtoken1234",
            "https://alice:superpass123@api.example.com/hook",
        ]
        .into_iter()
        .enumerate()
        {
            let op_id = format!("op-unredacted-deny-{idx}");
            let unredacted_req = base_propose(&op_id, unredacted_target);
            let err = propose_effect(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &unredacted_req,
                "desktop_host",
                Some(&dir),
            )
            .expect_err("unredacted or suffixed secret must fail secret boundary");
            assert!(matches!(err, EffectError::SecretBoundaryViolation(_)));
        }

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opid01_mutation_control_conflict_guard() {
        let dir = temp_dir("opid01");
        let mut store = LedgerStore::open(&dir).expect("open ledger");
        set_mode(&mut store, "proj-unit", "auto");
        let epoch = FencingEpoch::new(1);

        let mut first = base_propose("op-conflict", "src/a.ts");
        first.scopes = Some(vec!["workspace_write".to_string()]);
        let r1 = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &first,
            "desktop_host",
            Some(&dir),
        )
        .expect("initial propose");
        assert_eq!(r1.decision, "ALLOW");

        let mut changed_scope = first.clone();
        changed_scope.scopes = Some(vec!["other_scope".to_string()]);
        let conflict = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &changed_scope,
            "desktop_host",
            Some(&dir),
        )
        .expect_err("changed scopes must trigger OPID-01 conflict");
        assert!(matches!(
            conflict,
            EffectError::OperationInputConflict { .. }
        ));

        let bypassed = propose_effect_impl(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &changed_scope,
            "desktop_host",
            Some(&dir),
            true,
            false,
            false,
            crate::plan_mode::PlanReadonlyMutationControls::STRICT,
        )
        .expect("mutation control: disabling OPID-01 guard skips conflict error");
        assert_eq!(bypassed.grant_id, r1.grant_id);

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn eff01_and_t13_mutation_controls_grant_and_revalidation_guards() {
        let dir = temp_dir("eff01-t13");
        let mut store = LedgerStore::open(&dir).expect("open ledger");
        set_mode(&mut store, "proj-unit", "auto");
        let epoch = FencingEpoch::new(1);

        let p1 = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &base_propose("op-eff1", "src/one.ts"),
            "desktop_host",
            Some(&dir),
        )
        .expect("propose 1");
        let first_req = EffectDispatchRequestPayload {
            grant_id: p1.grant_id.clone(),
            execution_identity: "exec-1".to_string(),
            project_id: "proj-unit".to_string(),
            ..Default::default()
        };
        dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &first_req,
            "desktop_host",
            Some(&dir),
        )
        .expect("first dispatch succeeds");

        let second_req = EffectDispatchRequestPayload {
            grant_id: p1.grant_id,
            execution_identity: "exec-2".to_string(),
            project_id: "proj-unit".to_string(),
            ..Default::default()
        };
        let dup_err = dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &second_req,
            "desktop_host",
            Some(&dir),
        )
        .expect_err("double dispatch must fail closed under EFF-01");
        assert!(matches!(dup_err, EffectError::InvalidDispatch(_)));

        dispatch_effect_impl(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &second_req,
            "desktop_host",
            Some(&dir),
            false,
            true,
        )
        .expect("mutation control: disabling EFF-01 grant guard allows double dispatch");

        // T13 mutation control: grant proposed under Auto, tightened to Manual before dispatch.
        let p2 = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &base_propose("op-t13", "src/two.ts"),
            "desktop_host",
            Some(&dir),
        )
        .expect("propose 2");
        set_mode(&mut store, "proj-unit", "manual");

        let t13_req = EffectDispatchRequestPayload {
            grant_id: p2.grant_id,
            execution_identity: "exec-3".to_string(),
            project_id: "proj-unit".to_string(),
            ..Default::default()
        };
        let t13_err = dispatch_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &t13_req,
            "desktop_host",
            Some(&dir),
        )
        .expect_err("tightened Manual policy must block dispatch under T13");
        assert!(matches!(t13_err, EffectError::PolicyDenied(_)));

        dispatch_effect_impl(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &t13_req,
            "desktop_host",
            Some(&dir),
            true,
            false,
        )
        .expect("mutation control: disabling T13 revalidation allows stale grant dispatch");

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn t4_outside_mcp_write_mandatory_scope_and_grant_binding() {
        let dir = temp_dir("t4-outside-mcp");
        let mut store = LedgerStore::open(&dir).expect("open ledger");
        set_project_policy(
            &mut store,
            &PolicySetRequestPayload {
                project_id: "proj-t4".to_string(),
                mode: "auto".to_string(),
                rules: vec![PolicyRuleWire {
                    id: "allow-star".to_string(),
                    effect_class_prefix: "*".to_string(),
                    target_contains: None,
                    scope: None,
                    effect: "allow".to_string(),
                }],
                extra_critical_scopes: vec![],
            },
            "desktop_host",
        )
        .expect("set wildcard allow policy");
        let epoch = FencingEpoch::new(1);

        // 1. Even with a wildcard Allow rule, outside_mcp_write is mandatory critical -> REQUIRE_APPROVAL.
        let ungranted = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-ungranted".to_string(),
                effect_class: "mcp.write.probe".to_string(),
                exact_target: "probe".to_string(),
                input_digest: "a".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("mcp-client:sess-1".to_string()),
                permission_mode: Some("manual".to_string()),
                scopes: Some(vec!["outside_mcp_write".to_string()]),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect("ungranted propose succeeds with REQUIRE_APPROVAL");
        assert_eq!(ungranted.decision, "REQUIRE_APPROVAL");
        assert!(ungranted.grant_id.is_empty());

        // 2. Raw explicit_decision ALLOW without validated authorization_grant_id on fresh outside_mcp_write is rejected.
        let raw_allow_err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-raw-allow".to_string(),
                effect_class: "mcp.write.probe".to_string(),
                exact_target: "probe".to_string(),
                input_digest: "b".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("mcp-client:sess-1".to_string()),
                permission_mode: Some("manual".to_string()),
                scopes: Some(vec!["outside_mcp_write".to_string()]),
                explicit_decision: Some("ALLOW".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect_err("raw ALLOW without authorization_grant_id must fail");
        assert!(matches!(raw_allow_err, EffectError::InvalidGrant(_)));

        // 3. Issue a valid scoped mcp.client.grant for sess-1 + mcp.write.probe:probe.
        let cap_grant = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-cap-grant".to_string(),
                effect_class: "mcp.client.grant".to_string(),
                exact_target: "sess-1:mcp.write.probe:probe".to_string(),
                input_digest: "c".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("workbench-user".to_string()),
                permission_mode: Some("auto".to_string()),
                explicit_decision: Some("ALLOW".to_string()),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect("issue cap grant");
        assert_eq!(cap_grant.decision, "ALLOW");

        let authorized = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-authorized".to_string(),
                effect_class: "mcp.write.probe".to_string(),
                exact_target: "probe".to_string(),
                input_digest: "d".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("mcp-client:sess-1".to_string()),
                permission_mode: Some("manual".to_string()),
                scopes: Some(vec!["outside_mcp_write".to_string()]),
                authorization_grant_id: Some(cap_grant.grant_id.clone()),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect("valid authorization_grant_id authorizes outside_mcp_write");
        assert_eq!(authorized.decision, "ALLOW");

        // 4. Forged grant id, wrong session, wrong class, wrong target, wrong project, and expired grant all fail.
        for (op, proj, sess, cls, tgt, gid) in [
            (
                "t4-forged",
                "proj-t4",
                "mcp-client:sess-1",
                "mcp.write.probe",
                "probe",
                "grant-forged-1234",
            ),
            (
                "t4-wrong-session",
                "proj-t4",
                "mcp-client:sess-other",
                "mcp.write.probe",
                "probe",
                cap_grant.grant_id.as_str(),
            ),
            (
                "t4-wrong-class",
                "proj-t4",
                "mcp-client:sess-1",
                "mcp.write.other",
                "probe",
                cap_grant.grant_id.as_str(),
            ),
            (
                "t4-wrong-target",
                "proj-t4",
                "mcp-client:sess-1",
                "mcp.write.probe",
                "other",
                cap_grant.grant_id.as_str(),
            ),
            (
                "t4-wrong-proj",
                "proj-other",
                "mcp-client:sess-1",
                "mcp.write.probe",
                "probe",
                cap_grant.grant_id.as_str(),
            ),
        ] {
            let err = propose_effect(
                &mut store,
                ProtocolVersion::V2,
                epoch,
                &EffectProposeRequestPayload {
                    logical_operation_id: op.to_string(),
                    effect_class: cls.to_string(),
                    exact_target: tgt.to_string(),
                    input_digest: "e".repeat(64),
                    project_id: proj.to_string(),
                    principal_id: Some(sess.to_string()),
                    permission_mode: Some("manual".to_string()),
                    scopes: Some(vec!["outside_mcp_write".to_string()]),
                    authorization_grant_id: Some(gid.to_string()),
                    ..Default::default()
                },
                "desktop_host",
                Some(&dir),
            )
            .expect_err("forged or mismatched grant must fail");
            assert!(matches!(err, EffectError::InvalidGrant(_)), "{op}");
        }

        let short_grant = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-short-grant".to_string(),
                effect_class: "mcp.client.grant".to_string(),
                exact_target: "sess-1:mcp.write.probe:probe".to_string(),
                input_digest: "f".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("workbench-user".to_string()),
                permission_mode: Some("auto".to_string()),
                explicit_decision: Some("ALLOW".to_string()),
                ttl_ms: Some(1),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect("issue short-lived grant");
        std::thread::sleep(std::time::Duration::from_millis(10));
        let expired_err = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-expired".to_string(),
                effect_class: "mcp.write.probe".to_string(),
                exact_target: "probe".to_string(),
                input_digest: "0".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("mcp-client:sess-1".to_string()),
                permission_mode: Some("manual".to_string()),
                scopes: Some(vec!["outside_mcp_write".to_string()]),
                authorization_grant_id: Some(short_grant.grant_id),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect_err("expired grant must fail");
        assert!(matches!(expired_err, EffectError::InvalidGrant(_)));

        // 5. Explicit Blocked rule still overrides a valid authorization_grant_id.
        set_project_policy(
            &mut store,
            &PolicySetRequestPayload {
                project_id: "proj-t4".to_string(),
                mode: "auto".to_string(),
                rules: vec![PolicyRuleWire {
                    id: "block-probe".to_string(),
                    effect_class_prefix: "mcp.write.probe".to_string(),
                    target_contains: None,
                    scope: None,
                    effect: "blocked".to_string(),
                }],
                extra_critical_scopes: vec![],
            },
            "desktop_host",
        )
        .expect("set blocked rule");
        let denied = propose_effect(
            &mut store,
            ProtocolVersion::V2,
            epoch,
            &EffectProposeRequestPayload {
                logical_operation_id: "t4-blocked-overrides-grant".to_string(),
                effect_class: "mcp.write.probe".to_string(),
                exact_target: "probe".to_string(),
                input_digest: "1".repeat(64),
                project_id: "proj-t4".to_string(),
                principal_id: Some("mcp-client:sess-1".to_string()),
                permission_mode: Some("manual".to_string()),
                scopes: Some(vec!["outside_mcp_write".to_string()]),
                authorization_grant_id: Some(cap_grant.grant_id),
                ..Default::default()
            },
            "desktop_host",
            Some(&dir),
        )
        .expect("blocked rule returns DENY decision");
        assert_eq!(denied.decision, "DENY");

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
