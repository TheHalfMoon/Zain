#![forbid(unsafe_code)]

//! C-05 deterministic policy engine (ADR-007 / 17 §2.3 / POL-01 / T13).
//!
//! Precedence:
//! 1. Unconditional deny floors (data-root protection, browser hard-blocks)
//! 2. Explicit Blocked rules (`deny-overrides`: `Skip` never overrides `Blocked`)
//! 3. Explicit deny decision
//! 4. Mandatory + caller-extended critical scopes (require explicit approval)
//! 5. Per-tool `Ask` / `Allow` rules
//! 6. Mode default (`Manual` / `Auto` / `Skip`)

use std::collections::BTreeSet;
use std::path::Path;

use zain_contracts::{PolicyRuleWire, ProtocolVersion};

pub const MANDATORY_CRITICAL_SCOPES: [&str; 8] = [
    "out_of_worktree_write",
    "protected_ref_mutation",
    "unallowlisted_egress",
    "credential_store_access",
    "data_root_access",
    "outside_mcp_write",
    "bulk_delete",
    "tracked_tree_delete",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionMode {
    Manual,
    Auto,
    Skip,
}

impl PermissionMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "manual" | "supervised" => Some(Self::Manual),
            "auto" => Some(Self::Auto),
            "skip" => Some(Self::Skip),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Auto => "auto",
            Self::Skip => "skip",
        }
    }

    const fn permissiveness_rank(self) -> u8 {
        match self {
            Self::Manual => 0,
            Self::Auto => 1,
            Self::Skip => 2,
        }
    }

    /// Never allow a per-request mode to widen beyond the stored project ceiling.
    pub const fn clamp(project_ceiling: Self, requested: Self) -> Self {
        if requested.permissiveness_rank() <= project_ceiling.permissiveness_rank() {
            requested
        } else {
            project_ceiling
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleEffect {
    Allow,
    Ask,
    Blocked,
}

impl RuleEffect {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "blocked" | "deny" => Some(Self::Blocked),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Blocked => "blocked",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRule {
    pub id: String,
    pub effect_class_prefix: String,
    pub target_contains: Option<String>,
    pub scope: Option<String>,
    pub effect: RuleEffect,
}

impl PolicyRule {
    pub fn from_wire(wire: &PolicyRuleWire) -> Result<Self, String> {
        if wire.id.trim().is_empty() {
            return Err("policy rule `id` must be non-empty".to_string());
        }
        if wire.effect_class_prefix.trim().is_empty() {
            return Err("policy rule `effect_class_prefix` must be non-empty".to_string());
        }
        let effect = RuleEffect::parse(&wire.effect)
            .ok_or_else(|| format!("unknown policy rule effect `{}`", wire.effect))?;
        Ok(Self {
            id: wire.id.clone(),
            effect_class_prefix: wire.effect_class_prefix.clone(),
            target_contains: wire.target_contains.clone(),
            scope: wire.scope.clone(),
            effect,
        })
    }

    pub fn to_wire(&self) -> PolicyRuleWire {
        PolicyRuleWire {
            id: self.id.clone(),
            effect_class_prefix: self.effect_class_prefix.clone(),
            target_contains: self.target_contains.clone(),
            scope: self.scope.clone(),
            effect: self.effect.as_str().to_string(),
        }
    }

    fn matches(&self, effect_class: &str, exact_target: &str, scopes: &[String]) -> bool {
        if self.effect_class_prefix != "*" && !effect_class.starts_with(&self.effect_class_prefix) {
            return false;
        }
        if let Some(substr) = &self.target_contains
            && !exact_target
                .to_ascii_lowercase()
                .contains(&substr.to_ascii_lowercase())
        {
            return false;
        }
        if let Some(required_scope) = &self.scope
            && !scopes.iter().any(|s| s == required_scope)
        {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectPolicy {
    pub project_id: String,
    pub mode: PermissionMode,
    pub rules: Vec<PolicyRule>,
    pub critical_scopes: Vec<String>,
    pub has_explicit_store_entry: bool,
}

impl ProjectPolicy {
    pub fn merge_critical_scopes(extra: &[String]) -> Vec<String> {
        let mut set = BTreeSet::new();
        for scope in MANDATORY_CRITICAL_SCOPES {
            set.insert(scope.to_string());
        }
        for scope in extra {
            let trimmed = scope.trim();
            if !trimmed.is_empty() {
                set.insert(trimmed.to_string());
            }
        }
        set.into_iter().collect()
    }

    pub fn default_for_project(project_id: impl Into<String>, mode: PermissionMode) -> Self {
        Self {
            project_id: project_id.into(),
            mode,
            rules: Vec::new(),
            critical_scopes: Self::merge_critical_scopes(&[]),
            has_explicit_store_entry: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplicitDecision {
    Allow,
    Deny,
}

impl ExplicitDecision {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_uppercase().as_str() {
            "ALLOW" => Ok(Self::Allow),
            "DENY" => Ok(Self::Deny),
            other => Err(format!("unknown explicit_decision `{other}`")),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "ALLOW",
            Self::Deny => "DENY",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow {
        reason: String,
    },
    RequireApproval {
        reason: String,
    },
    Deny {
        reason: String,
        rule_id: Option<String>,
    },
}

pub struct PolicyEvalInput<'a> {
    pub protocol_version: ProtocolVersion,
    pub effect_class: &'a str,
    pub exact_target: &'a str,
    pub scopes: &'a [String],
    pub requested_mode: Option<PermissionMode>,
    pub explicit_decision: Option<ExplicitDecision>,
    pub data_root: Option<&'a Path>,
}

fn lexical_normalize_path(raw: &str) -> String {
    let slash_replaced = raw.replace('\\', "/");
    let lower = slash_replaced.to_ascii_lowercase();
    let stripped = if let Some(rest) = lower.strip_prefix("//?/unc/") {
        format!("//{rest}")
    } else if let Some(rest) = lower.strip_prefix("/??/unc/") {
        format!("//{rest}")
    } else if let Some(rest) = lower.strip_prefix("//?/") {
        rest.to_string()
    } else if let Some(rest) = lower.strip_prefix("/??/") {
        rest.to_string()
    } else if let Some(rest) = lower.strip_prefix("//./") {
        rest.to_string()
    } else {
        lower
    };

    let bytes = stripped.as_bytes();
    let (prefix, rooted, tail) =
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive = &stripped[..2];
            let rest = &stripped[2..];
            if let Some(after_slash) = rest.strip_prefix('/') {
                (drive.to_string(), true, after_slash)
            } else {
                (drive.to_string(), false, rest)
            }
        } else if let Some(rest) = stripped.strip_prefix("//") {
            ("//".to_string(), true, rest)
        } else if let Some(rest) = stripped.strip_prefix('/') {
            (String::new(), true, rest)
        } else {
            (String::new(), false, stripped.as_str())
        };

    let mut stack: Vec<&str> = Vec::new();
    for seg in tail.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !stack.is_empty() && stack.last() != Some(&"..") {
                stack.pop();
            } else if !rooted {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }

    let mut out = prefix;
    if rooted && !out.ends_with('/') {
        out.push('/');
    }
    out.push_str(&stack.join("/"));
    out
}

fn targets_data_root(exact_target: &str, scopes: &[String], data_root: Option<&Path>) -> bool {
    targets_data_root_impl(exact_target, scopes, data_root, false)
}

fn targets_data_root_impl(
    exact_target: &str,
    scopes: &[String],
    data_root: Option<&Path>,
    skip_lexical_norm: bool,
) -> bool {
    if scopes.iter().any(|s| s == "data_root_access") {
        return true;
    }
    let raw_lower = exact_target.replace('\\', "/").to_ascii_lowercase();
    let normalized = if skip_lexical_norm {
        raw_lower.clone()
    } else {
        lexical_normalize_path(exact_target)
    };
    for protected_name in [
        "zain-ledger.sqlite3",
        "fencing_epoch",
        "zain-core.lock",
        "zain-core-effect-spike",
        "effect_receipts.jsonl",
    ] {
        if raw_lower.contains(protected_name) || normalized.contains(protected_name) {
            return true;
        }
    }
    if let Some(root) = data_root {
        let root_norm = if skip_lexical_norm {
            root.to_string_lossy()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase()
        } else {
            lexical_normalize_path(&root.to_string_lossy())
        };
        if !root_norm.is_empty()
            && (normalized == root_norm
                || normalized.starts_with(&format!("{root_norm}/"))
                || (root_norm.ends_with('/') && normalized.starts_with(&root_norm)))
        {
            return true;
        }
        if !skip_lexical_norm {
            let norm_bytes = normalized.as_bytes();
            let is_drive_relative = norm_bytes.len() >= 2
                && norm_bytes[0].is_ascii_alphabetic()
                && norm_bytes[1] == b':'
                && !norm_bytes.get(2).is_some_and(|b| *b == b'/');
            let path_part = if is_drive_relative {
                &normalized[2..]
            } else {
                normalized.as_str()
            };
            let norm_segs: Vec<&str> = path_part.split('/').filter(|s| !s.is_empty()).collect();
            if norm_segs.first() == Some(&"..") || is_drive_relative {
                let rest: Vec<&str> = norm_segs.into_iter().skip_while(|s| *s == "..").collect();
                let root_segs: Vec<&str> = root_norm
                    .split('/')
                    .filter(|s| !s.is_empty() && !s.ends_with(':'))
                    .collect();
                if !rest.is_empty() && !root_segs.is_empty() {
                    for start in 0..root_segs.len() {
                        let suffix = &root_segs[start..];
                        if rest.len() >= suffix.len() && &rest[..suffix.len()] == suffix {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

fn is_hard_blocked_browser_effect(effect_class: &str, scopes: &[String]) -> bool {
    matches!(
        effect_class,
        "browser.payment"
            | "browser.credential"
            | "browser.credential.fill"
            | "browser.account.create"
            | "browser.download.executable"
    ) || effect_class.starts_with("browser.preview.")
        || effect_class.starts_with("browser.payment.")
        || effect_class.starts_with("browser.credential.")
        || (effect_class.starts_with("browser.")
            && scopes
                .iter()
                .any(|s| s == "credential_store_access" || s == "executable_download"))
}

fn is_read_only_safe_class(effect_class: &str) -> bool {
    matches!(
        effect_class,
        "ledger.verify" | "fs.read" | "acp.fs.read_text_file" | "git.status"
    ) || effect_class.starts_with("read.")
}

/// Effect classes allowed inside a `review_readonly_session` (`ZCR-T17`, `19 §2`).
pub fn is_allowed_reviewer_session_effect(effect_class: &str) -> bool {
    matches!(
        effect_class,
        "review.disposition" | "fs.read" | "acp.fs.read_text_file" | "git.status"
    ) || effect_class.starts_with("read.")
        || effect_class.starts_with("mcp.review.read_broker")
}

fn is_onedrive_synced_path(exact_target: &str) -> bool {
    let raw_lower = exact_target.replace('\\', "/").to_ascii_lowercase();
    let normalized = lexical_normalize_path(exact_target);
    for candidate in [raw_lower.as_str(), normalized.as_str()] {
        for seg in candidate.split('/').filter(|s| !s.is_empty()) {
            if seg == "onedrive"
                || seg == "onedriveconsumer"
                || seg == "onedrivecommercial"
                || seg.starts_with("onedrive - ")
            {
                return true;
            }
        }
    }
    false
}

fn is_bare_protected_system_or_profile_root(exact_target: &str) -> bool {
    let normalized = lexical_normalize_path(exact_target);
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return true;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return true;
    }
    // Strip drive prefix (`c:/...`) when classifying Windows system and profile roots.
    let after_drive = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'/'
    {
        Some(&trimmed[3..])
    } else {
        None
    };
    if let Some(rel) = after_drive {
        if rel == "windows"
            || rel.starts_with("windows/")
            || rel == "program files"
            || rel.starts_with("program files/")
            || rel == "program files (x86)"
            || rel.starts_with("program files (x86)/")
            || rel == "programdata"
            || rel.starts_with("programdata/")
            || rel == "users"
        {
            return true;
        }
        let segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        if segs.first() == Some(&"users") {
            if segs.len() == 2 {
                return true;
            }
            if segs.len() == 3 && matches!(segs[2], "desktop" | "documents" | "downloads") {
                return true;
            }
        }
        return false;
    }

    let posix_segs: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if matches!(posix_segs.first(), Some(&"home" | &"users")) {
        if posix_segs.len() == 2 {
            return true;
        }
        if posix_segs.len() == 3 && matches!(posix_segs[2], "desktop" | "documents" | "downloads") {
            return true;
        }
    }
    false
}

fn is_system_binary_exec_target(effect_class: &str, exact_target: &str) -> bool {
    if !matches!(effect_class, "process.spawn" | "shell.exec" | "terminal.create") {
        return false;
    }
    let normalized = lexical_normalize_path(exact_target);
    let trimmed = normalized.trim_end_matches('/');
    let bytes = trimmed.as_bytes();
    if !(bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'/')
    {
        return false;
    }
    let rel = &trimmed[3..];
    let under_system_program_root = rel.starts_with("windows/")
        || rel.starts_with("program files/")
        || rel.starts_with("program files (x86)/");
    if !under_system_program_root {
        return false;
    }
    let file_name = rel.rsplit('/').next().unwrap_or("");
    !file_name.is_empty()
        && (file_name.ends_with(".exe")
            || file_name.ends_with(".com")
            || file_name.ends_with(".bat")
            || file_name.ends_with(".cmd"))
}

fn is_ripgrep_read_only_search(effect_class: &str, exact_target: &str, scopes: &[String]) -> bool {
    if effect_class != "process.spawn" || !scopes.iter().any(|s| s == "read_only_search") {
        return false;
    }
    let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(exact_target)
    else {
        return false;
    };
    obj.get("tool").and_then(serde_json::Value::as_str) == Some("ripgrep")
}

/// Returns true when `target` is a descendant under Desktop/Documents/Downloads.
fn is_protected_profile_descendant(target: &str) -> bool {
    let normalized = lexical_normalize_path(target);
    let trimmed = normalized.trim_end_matches('/');
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        let segs: Vec<&str> = trimmed[3..]
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        return segs.first() == Some(&"users")
            && segs.len() > 3
            && matches!(segs[2], "desktop" | "documents" | "downloads");
    }
    let posix_segs: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    matches!(posix_segs.first(), Some(&"home" | &"users"))
        && posix_segs.len() > 3
        && matches!(posix_segs[2], "desktop" | "documents" | "downloads")
}

fn matches_sensitive_user_candidate(candidate: &str) -> bool {
    let raw_lower = candidate.replace('\\', "/").to_ascii_lowercase();
    let normalized = lexical_normalize_path(candidate);
    for normalized_or_raw in [raw_lower.as_str(), normalized.as_str()] {
        let trimmed = normalized_or_raw.trim().trim_end_matches('/');
        if trimmed.contains("/.ssh/")
            || trimmed.ends_with("/.ssh")
            || trimmed.starts_with(".ssh/")
            || trimmed == ".ssh"
            || trimmed.contains("/.gnupg/")
            || trimmed.ends_with("/.gnupg")
            || trimmed.starts_with(".gnupg/")
            || trimmed == ".gnupg"
            || trimmed.contains("/.aws/credentials")
            || trimmed.contains("/.aws/config")
            || trimmed.contains("/.kube/config")
            || trimmed.contains("/.docker/config.json")
            || trimmed.contains("/.git-credentials")
            || trimmed.ends_with("/.npmrc")
            || trimmed.contains("/.npmrc/")
            || trimmed.ends_with("/.netrc")
            || trimmed.ends_with("/.pypirc")
        {
            return true;
        }
        for token in trimmed.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | '|' | '&' | '=')) {
            let tok = token.trim_end_matches('/');
            if tok.contains("/.ssh/")
                || tok.ends_with("/.ssh")
                || tok.starts_with(".ssh/")
                || tok == ".ssh"
                || tok.contains("/.gnupg/")
                || tok.ends_with("/.gnupg")
                || tok.starts_with(".gnupg/")
                || tok == ".gnupg"
                || tok.contains("/.aws/credentials")
                || tok.ends_with("/.aws/config")
                || tok.ends_with("/.kube/config")
                || tok.ends_with("/.docker/config.json")
                || tok.ends_with("/.git-credentials")
                || tok.ends_with("/.npmrc")
                || tok.ends_with("/.netrc")
                || tok.ends_with("/.pypirc")
            {
                return true;
            }
        }
    }
    false
}

fn json_contains_sensitive_user_path(val: &serde_json::Value) -> bool {
    match val {
        serde_json::Value::String(s) => matches_sensitive_user_candidate(s),
        serde_json::Value::Array(arr) => arr.iter().any(json_contains_sensitive_user_path),
        serde_json::Value::Object(obj) => obj.values().any(json_contains_sensitive_user_path),
        _ => false,
    }
}

/// Returns true when `target` names a sensitive user credential/key path (`DG-N13`).
pub fn is_sensitive_user_path(exact_target: &str) -> bool {
    if exact_target.trim_start().starts_with('{')
        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(exact_target)
        && json_contains_sensitive_user_path(&parsed)
    {
        return true;
    }
    matches_sensitive_user_candidate(exact_target)
}

pub fn evaluate_policy(policy: &ProjectPolicy, input: &PolicyEvalInput<'_>) -> PolicyDecision {
    evaluate_policy_all_flags(policy, input, false, false, false, false, false)
}

pub fn evaluate_policy_for_mutation_test(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_data_root_floor: bool,
) -> PolicyDecision {
    evaluate_policy_all_flags(policy, input, false, false, skip_data_root_floor, false, false)
}

pub fn evaluate_policy_for_reviewer_mutation_test(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_reviewer_readonly_floor: bool,
) -> PolicyDecision {
    evaluate_policy_all_flags(
        policy,
        input,
        false,
        false,
        false,
        skip_reviewer_readonly_floor,
        false,
    )
}

pub fn evaluate_policy_for_sensitive_path_mutation_test(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_sensitive_path_floor: bool,
) -> PolicyDecision {
    evaluate_policy_all_flags(
        policy,
        input,
        false,
        false,
        false,
        false,
        skip_sensitive_path_floor,
    )
}

#[cfg(test)]
pub(crate) fn evaluate_policy_impl(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_browser_floor: bool,
    skip_protected_path_floor: bool,
) -> PolicyDecision {
    evaluate_policy_all_flags(
        policy,
        input,
        skip_browser_floor,
        skip_protected_path_floor,
        false,
        false,
        false,
    )
}

pub(crate) fn evaluate_policy_with_reviewer_floor_flag(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_reviewer_readonly_floor: bool,
) -> PolicyDecision {
    evaluate_policy_all_flags(
        policy,
        input,
        false,
        false,
        false,
        skip_reviewer_readonly_floor,
        false,
    )
}

fn evaluate_policy_all_flags(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_browser_floor: bool,
    skip_protected_path_floor: bool,
    skip_data_root_floor: bool,
    skip_reviewer_readonly_floor: bool,
    skip_sensitive_path_floor: bool,
) -> PolicyDecision {
    // 1. Unconditional safety floor: reviewer read-only, data-root, protected roots, & browser hard blocks.
    if !skip_reviewer_readonly_floor
        && input.scopes.iter().any(|s| s == "review_readonly_session")
        && !is_allowed_reviewer_session_effect(input.effect_class)
    {
        return PolicyDecision::Deny {
            reason: "reviewer_readonly_floor: reviewer session cannot write, spawn, or mutate state"
                .to_string(),
            rule_id: Some("floor:reviewer_readonly".to_string()),
        };
    }
    if !skip_data_root_floor && targets_data_root(input.exact_target, input.scopes, input.data_root)
    {
        return PolicyDecision::Deny {
            reason: "data_root_deny_floor".to_string(),
            rule_id: Some("floor:data_root".to_string()),
        };
    }
    if !skip_protected_path_floor && !is_read_only_safe_class(input.effect_class) {
        let is_out_of_worktree = input
            .scopes
            .iter()
            .any(|s| s == "out_of_worktree_write" || s == "outside_workspace_delete");
        if input.scopes.iter().any(|s| {
            s == "protected_path"
                || s == "sibling_workspace"
                || s == "direct_worktree_folder_delete"
        }) || (!is_system_binary_exec_target(input.effect_class, input.exact_target)
            && is_bare_protected_system_or_profile_root(input.exact_target))
            || (is_out_of_worktree && is_protected_profile_descendant(input.exact_target))
        {
            return PolicyDecision::Deny {
                reason: "protected path or sibling workspace mutation is unconditionally denied"
                    .to_string(),
                rule_id: Some("floor:protected_path".to_string()),
            };
        }
        let founder_cloud_allowlisted = input
            .scopes
            .iter()
            .any(|s| s == "founder_cloud_reparse_allowlisted");
        if input.scopes.iter().any(|s| s == "onedrive_unallowlisted")
            || (is_onedrive_synced_path(input.exact_target) && !founder_cloud_allowlisted)
        {
            return PolicyDecision::Deny {
                reason: "OneDrive/cloud-synced workspace paths are refused in R1 unless cloud-file reparse tag is founder-allowlisted; resuming sync after local deletions propagates them to the cloud".to_string(),
                rule_id: Some("floor:onedrive_synced_root".to_string()),
            };
        }
    }
    if !skip_browser_floor && is_hard_blocked_browser_effect(input.effect_class, input.scopes) {
        return PolicyDecision::Deny {
            reason: "browser_hard_block_floor".to_string(),
            rule_id: Some("floor:browser".to_string()),
        };
    }

    let is_initial_terminal_input = input.effect_class == "process.spawn"
        && input.scopes.iter().any(|s| s == "initial_terminal_input");

    // 2. Deny-overrides: a matching Blocked rule denies in EVERY mode (including Skip).
    for rule in &policy.rules {
        if rule.effect == RuleEffect::Blocked
            && (rule.matches(input.effect_class, input.exact_target, input.scopes)
                || (is_initial_terminal_input
                    && rule.matches("terminal.input", input.exact_target, input.scopes)))
        {
            return PolicyDecision::Deny {
                reason: format!("blocked by rule `{}`", rule.id),
                rule_id: Some(rule.id.clone()),
            };
        }
    }

    // 3. Explicit denial from human approval prompt.
    if input.explicit_decision == Some(ExplicitDecision::Deny) {
        return PolicyDecision::Deny {
            reason: "explicit_deny".to_string(),
            rule_id: None,
        };
    }

    // 4. Mandatory & project critical scopes (17 §2.3) require explicit human approval.
    let critical_set: BTreeSet<&str> = policy
        .critical_scopes
        .iter()
        .map(String::as_str)
        .chain(MANDATORY_CRITICAL_SCOPES)
        .collect();
    if let Some(hit_scope) = input
        .scopes
        .iter()
        .find(|scope| critical_set.contains(scope.as_str()))
    {
        if input.explicit_decision == Some(ExplicitDecision::Allow) {
            return PolicyDecision::Allow {
                reason: format!("explicit_allow_for_critical_scope:{hit_scope}"),
            };
        }
        return PolicyDecision::RequireApproval {
            reason: format!("critical_scope_requires_approval:{hit_scope}"),
        };
    }

    // 4b. Sensitive user path approval floor (DG-N13): any access (including reads & process spawns)
    // targeting `~/.ssh`, `~/.gnupg`, etc. always requires explicit human approval even in Auto or Skip modes.
    if !skip_sensitive_path_floor && is_sensitive_user_path(input.exact_target) {
        if input.explicit_decision == Some(ExplicitDecision::Allow) {
            return PolicyDecision::Allow {
                reason: "explicit_allow_for_sensitive_user_path".to_string(),
            };
        }
        return PolicyDecision::RequireApproval {
            reason: "sensitive_user_path_requires_approval".to_string(),
        };
    }

    // 5. Explicit human allow (when no Blocked rule matched above).
    if input.explicit_decision == Some(ExplicitDecision::Allow) {
        return PolicyDecision::Allow {
            reason: "explicit_allow".to_string(),
        };
    }

    // 5b. Code Review cloud / secret-screen approval floor (`R14 §5.2`, `19 §2`, `ZCR-T33`).
    if input.effect_class == "review.run"
        && input
            .scopes
            .iter()
            .any(|s| s == "cloud_review_egress" || s == "review_secret_screen_hit")
    {
        return PolicyDecision::RequireApproval {
            reason: "cloud_review_or_secret_screen_requires_approval".to_string(),
        };
    }

    // 6. Per-tool Ask rules take precedence over Allow rules / permissive modes.
    for rule in &policy.rules {
        if rule.effect == RuleEffect::Ask
            && (rule.matches(input.effect_class, input.exact_target, input.scopes)
                || (is_initial_terminal_input
                    && rule.matches("terminal.input", input.exact_target, input.scopes)))
        {
            return PolicyDecision::RequireApproval {
                reason: format!("ask by rule `{}`", rule.id),
            };
        }
    }

    if input.effect_class == "review.run"
        && input.scopes.iter().any(|s| s == "local_review_route")
    {
        return PolicyDecision::Allow {
            reason: "local_review_run_default_allow".to_string(),
        };
    }

    if input.effect_class.starts_with("mcp.review.read_broker")
        && input.scopes.iter().any(|s| s == "review_readonly_session")
    {
        return PolicyDecision::Allow {
            reason: "reviewer_read_broker_default_allow".to_string(),
        };
    }

    if input.effect_class == "review.disposition" {
        return PolicyDecision::Allow {
            reason: "review_disposition_default_allow".to_string(),
        };
    }

    // 7. Per-tool Allow rules.
    for rule in &policy.rules {
        if rule.effect == RuleEffect::Allow
            && rule.matches(input.effect_class, input.exact_target, input.scopes)
        {
            return PolicyDecision::Allow {
                reason: format!("allow by rule `{}`", rule.id),
            };
        }
    }

    // 8. Mode default: stored project policy clamps requested mode; V1 legacy `acp.fs.write`
    // without explicit project policy keeps `Auto` behavior for v1 backward compatibility.
    let effective_mode = if policy.has_explicit_store_entry {
        match input.requested_mode {
            Some(req) => PermissionMode::clamp(policy.mode, req),
            None => policy.mode,
        }
    } else if let Some(req) = input.requested_mode {
        req
    } else if input.protocol_version == ProtocolVersion::V1 && input.effect_class == "acp.fs.write"
    {
        PermissionMode::Auto
    } else {
        policy.mode
    };

    if is_read_only_safe_class(input.effect_class) {
        return PolicyDecision::Allow {
            reason: "safe_read_only".to_string(),
        };
    }

    match effective_mode {
        PermissionMode::Skip => PolicyDecision::Allow {
            reason: "mode_skip".to_string(),
        },
        PermissionMode::Auto => {
            if matches!(
                input.effect_class,
                "acp.fs.write"
                    | "fs.write"
                    | "fs.edit"
                    | "fs.create"
                    | "fs.mkdir"
                    | "fs.move"
                    | "brain.record"
            ) || is_ripgrep_read_only_search(input.effect_class, input.exact_target, input.scopes)
            {
                PolicyDecision::Allow {
                    reason: if input.effect_class == "process.spawn" {
                        "mode_auto_read_only_search".to_string()
                    } else {
                        "mode_auto_workspace_write".to_string()
                    },
                }
            } else {
                PolicyDecision::RequireApproval {
                    reason: "mode_auto_requires_approval".to_string(),
                }
            }
        }
        PermissionMode::Manual => PolicyDecision::RequireApproval {
            reason: "mode_manual_requires_approval".to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_data_root_blocks_traversal_extended_and_relative_escape() {
        let root = Path::new(r"C:\Users\Dev\AppData\core-data");
        assert!(targets_data_root(
            r"C:\Users\Dev\workspace\..\AppData\core-data\custom.db",
            &[],
            Some(root),
        ));
        assert!(targets_data_root(
            r"\\?\C:\Users\Dev\AppData\core-data\secret.bin",
            &[],
            Some(root),
        ));
        assert!(targets_data_root(
            "../core-data/custom.sqlite",
            &[],
            Some(root),
        ));
        assert!(targets_data_root(
            "sub/../../core-data/custom.sqlite",
            &[],
            Some(root),
        ));
        assert!(targets_data_root(
            r"\\?\UNC\server\share\core-data\custom.sqlite",
            &[],
            Some(Path::new(r"\\server\share\core-data")),
        ));
        assert!(targets_data_root(
            r"c:..\AppData\core-data\custom.db",
            &[],
            Some(root),
        ));
        assert!(targets_data_root(r"c:core-data\custom.db", &[], Some(root),));
        assert!(targets_data_root(
            r"\??\C:\Users\Dev\AppData\core-data\custom.db",
            &[],
            Some(root),
        ));
        assert!(!targets_data_root(
            r"C:\Users\Dev\workspace\src\lib.rs",
            &[],
            Some(root),
        ));
        assert!(!targets_data_root(r"c:src\lib.rs", &[], Some(root)));
    }

    #[test]
    fn mutation_control_skip_lexical_norm_exposes_traversal_bypass() {
        let root = Path::new(r"C:\Users\Dev\AppData\core-data");
        let traversal = r"C:\Users\Dev\workspace\..\AppData\core-data\custom.db";
        assert!(targets_data_root_impl(traversal, &[], Some(root), false));
        assert!(
            !targets_data_root_impl(traversal, &[], Some(root), true),
            "mutation control: disabling lexical normalization must expose traversal bypass"
        );
        assert!(
            !targets_data_root_impl("../core-data/custom.sqlite", &[], Some(root), true),
            "mutation control: disabling lexical normalization must expose relative escape"
        );
        assert!(
            !targets_data_root_impl(r"c:..\AppData\core-data\custom.db", &[], Some(root), true),
            "mutation control: disabling lexical normalization must expose drive-relative escape"
        );
    }

    #[test]
    fn mutation_control_brw_p02_skip_browser_floor_allows_payment_in_skip_mode() {
        let mut policy = ProjectPolicy::default_for_project("proj-brw", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;
        for effect_class in [
            "browser.payment",
            "browser.credential",
            "browser.account.create",
            "browser.download.executable",
            "browser.preview.navigate",
        ] {
            let input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class,
                exact_target: "https://example.test/checkout",
                scopes: &[],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: Some(ExplicitDecision::Allow),
                data_root: None,
            };
            assert!(
                matches!(
                    evaluate_policy_impl(&policy, &input, false, false),
                    PolicyDecision::Deny {
                        rule_id: Some(ref rule_id),
                        ..
                    } if rule_id == "floor:browser"
                ),
                "hard-blocked browser class `{effect_class}` must be denied in Skip mode"
            );
            assert!(
                matches!(
                    evaluate_policy_impl(&policy, &input, true, false),
                    PolicyDecision::Allow { .. }
                ),
                "BRW-P02 mutation control: skipping browser floor must expose Skip bypass for `{effect_class}`"
            );
        }
    }

    #[test]
    fn z19_protected_path_and_onedrive_floors_with_mutation_control() {
        let mut policy = ProjectPolicy::default_for_project("proj-z19", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;

        for protected_target in [
            r"C:\Users\Developer",
            r"C:\Users\Developer\Desktop",
            r"C:\Users\Developer\Documents",
            r"C:\Users\Developer\Downloads",
            r"C:\Windows\System32\drivers\etc\hosts",
            r"C:\Program Files\Example\file.txt",
        ] {
            let input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "fs.delete",
                exact_target: protected_target,
                scopes: &[],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: Some(ExplicitDecision::Allow),
                data_root: None,
            };
            assert!(
                matches!(
                    evaluate_policy_impl(&policy, &input, false, false),
                    PolicyDecision::Deny {
                        rule_id: Some(ref rule_id),
                        ..
                    } if rule_id == "floor:protected_path"
                ),
                "protected root `{protected_target}` must be unconditionally denied"
            );
            assert!(
                matches!(
                    evaluate_policy_impl(&policy, &input, false, true),
                    PolicyDecision::Allow { .. }
                ),
                "Z-19 mutation control: skipping protected_path floor exposes `{protected_target}`"
            );
        }

        // Normal file inside non-synced Temp or subfolder under Documents is not falsely matched by bare-root classifier.
        let safe_input = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.write",
            exact_target: r"C:\Users\Developer\AppData\Local\Temp\zain-ws\src\app.ts",
            scopes: &[],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: None,
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &safe_input),
            PolicyDecision::Allow { .. }
        ));

        // Sibling workspace & worktree folder direct delete scopes also trigger floor:protected_path.
        for scope in [
            "protected_path",
            "sibling_workspace",
            "direct_worktree_folder_delete",
        ] {
            let scoped_input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "fs.delete",
                exact_target: r"D:\Work\other-repo\src\index.ts",
                scopes: &[scope.to_string()],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: Some(ExplicitDecision::Allow),
                data_root: None,
            };
            assert!(matches!(
                evaluate_policy(&policy, &scoped_input),
                PolicyDecision::Deny {
                    rule_id: Some(ref rule_id),
                    ..
                } if rule_id == "floor:protected_path"
            ));
        }

        // OneDrive synced workspace paths denied by default even in Skip + ExplicitDecision::Allow.
        let onedrive_target = r"C:\Users\Developer\OneDrive\Desktop\repo\file.ts";
        let onedrive_denied = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.delete",
            exact_target: onedrive_target,
            scopes: &[],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: Some(ExplicitDecision::Allow),
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy_impl(&policy, &onedrive_denied, false, false),
            PolicyDecision::Deny {
                rule_id: Some(ref rule_id),
                ..
            } if rule_id == "floor:onedrive_synced_root"
        ));
        assert!(
            matches!(
                evaluate_policy_impl(&policy, &onedrive_denied, false, true),
                PolicyDecision::Allow { .. }
            ),
            "Z-19 mutation control: skipping onedrive floor allows write in Skip mode"
        );

        // Explicit founder allowlist scope permits OneDrive target when explicitly approved.
        let onedrive_allowlisted = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.write",
            exact_target: onedrive_target,
            scopes: &["founder_cloud_reparse_allowlisted".to_string()],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: Some(ExplicitDecision::Allow),
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &onedrive_allowlisted),
            PolicyDecision::Allow { .. }
        ));
    }

    #[test]
    fn z19_bulk_delete_and_tracked_tree_delete_mandatory_scopes() {
        let merged = ProjectPolicy::merge_critical_scopes(&[]);
        assert!(merged.contains(&"bulk_delete".to_string()));
        assert!(merged.contains(&"tracked_tree_delete".to_string()));

        let mut policy =
            ProjectPolicy::default_for_project("proj-z19-scopes", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;
        for scope in ["bulk_delete", "tracked_tree_delete"] {
            let unapproved = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "fs.delete",
                exact_target: r"D:\Work\repo\folder",
                scopes: &[scope.to_string()],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: None,
                data_root: None,
            };
            assert!(
                matches!(
                    evaluate_policy(&policy, &unapproved),
                    PolicyDecision::RequireApproval { .. }
                ),
                "mandatory scope `{scope}` must require approval even in Skip mode"
            );
            let approved = PolicyEvalInput {
                explicit_decision: Some(ExplicitDecision::Allow),
                ..unapproved
            };
            assert!(matches!(
                evaluate_policy(&policy, &approved),
                PolicyDecision::Allow { .. }
            ));
        }
    }

    #[test]
    fn z19_protected_profile_descendant_denied_when_outside_worktree() {
        let mut policy = ProjectPolicy::default_for_project("proj-profile-desc", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;
        let out_of_worktree_desktop = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "fs.write",
            exact_target: r"C:\Users\alice\Desktop\notes.txt",
            scopes: &["out_of_worktree_write".to_string()],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: Some(ExplicitDecision::Allow),
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &out_of_worktree_desktop),
            PolicyDecision::Deny {
                rule_id: Some(ref rule_id),
                ..
            } if rule_id == "floor:protected_path"
        ));

        let in_worktree_documents = PolicyEvalInput {
            exact_target: r"C:\Users\alice\Documents\repo\src\lib.rs",
            scopes: &[],
            ..out_of_worktree_desktop
        };
        assert!(matches!(
            evaluate_policy(&policy, &in_worktree_documents),
            PolicyDecision::Allow { .. }
        ));
    }

    #[test]
    fn dgn13_sensitive_user_paths_require_approval_with_mutation_control() {
        let mut policy =
            ProjectPolicy::default_for_project("proj-dgn13", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;

        for sensitive_target in [
            r"C:\Users\alice\.ssh\authorized_keys",
            "/home/alice/.ssh/id_ed25519",
            r"C:\Users\alice\.aws\credentials",
            "/home/alice/.gnupg/secring.gpg",
            "/home/alice/.npmrc",
        ] {
            let input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "fs.write",
                exact_target: sensitive_target,
                scopes: &[],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: None,
                data_root: None,
            };
            assert!(
                matches!(
                    evaluate_policy(&policy, &input),
                    PolicyDecision::RequireApproval { .. }
                ),
                "DG-N13: sensitive target `{sensitive_target}` must require approval even in Skip mode"
            );

            // Mutation control: disabling the sensitive path floor exposes auto-allow in Skip mode.
            assert!(
                matches!(
                    evaluate_policy_for_sensitive_path_mutation_test(&policy, &input, true),
                    PolicyDecision::Allow { .. }
                ),
                "DG-N13 mutation control: removing sensitive path floor exposes Allow"
            );

            // Explicit human approval allows when no Blocked rule exists.
            let approved = PolicyEvalInput {
                explicit_decision: Some(ExplicitDecision::Allow),
                ..input
            };
            assert!(matches!(
                evaluate_policy(&policy, &approved),
                PolicyDecision::Allow { .. }
            ));
            // DG-N13 also covers fs.read (with empty scopes) and JSON exact_target payloads (e.g. process.spawn cwd).
            for (effect_class, target) in [
                ("fs.read", sensitive_target),
                (
                    "process.spawn",
                    r#"{"shell":"pwsh.exe","command":"ls","cwd":"C:/Users/alice/.ssh"}"#,
                ),
                (
                    "process.spawn",
                    r#"{"shell":"bash","command":"cat ~/.ssh/id_ed25519","cwd":"/tmp"}"#,
                ),
            ] {
                let extra_input = PolicyEvalInput {
                    effect_class,
                    exact_target: target,
                    ..input
                };
                assert!(
                    matches!(
                        evaluate_policy(&policy, &extra_input),
                        PolicyDecision::RequireApproval { .. }
                    ),
                    "DG-N13: `{effect_class}` targeting `{target}` must require approval in Skip mode"
                );
            }
        }
    }

    #[test]
    fn windows_system_shell_exec_allowed_while_fs_mutations_remain_denied() {
        let mut policy = ProjectPolicy::default_for_project("proj-shell-exec", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;

        for shell_exe in [
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            r"C:\Windows\System32\cmd.exe",
            r"C:\Program Files\PowerShell\7\pwsh.exe",
        ] {
            let spawn_input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "process.spawn",
                exact_target: shell_exe,
                scopes: &[],
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: None,
                data_root: None,
            };
            assert!(
                !matches!(
                    evaluate_policy(&policy, &spawn_input),
                    PolicyDecision::Deny {
                        rule_id: Some(ref rule_id),
                        ..
                    } if rule_id == "floor:protected_path"
                ),
                "process.spawn on `{shell_exe}` should not trigger floor:protected_path"
            );

            for fs_class in ["fs.delete", "fs.write"] {
                let fs_input = PolicyEvalInput {
                    effect_class: fs_class,
                    ..spawn_input
                };
                assert!(
                    matches!(
                        evaluate_policy(&policy, &fs_input),
                        PolicyDecision::Deny {
                            rule_id: Some(ref rule_id),
                            ..
                        } if rule_id == "floor:protected_path"
                    ),
                    "`{fs_class}` on `{shell_exe}` must remain denied by floor:protected_path"
                );
            }
        }

        for denied_spawn in [
            (r"C:\Windows", &[][..]),
            (r"C:\Users\Developer", &[][..]),
            (r"C:\Windows\System32\cmd.exe", &["protected_path"][..]),
        ] {
            let scopes: Vec<String> = denied_spawn.1.iter().map(|s| (*s).to_string()).collect();
            let denied_input = PolicyEvalInput {
                protocol_version: ProtocolVersion::V2,
                effect_class: "process.spawn",
                exact_target: denied_spawn.0,
                scopes: &scopes,
                requested_mode: Some(PermissionMode::Skip),
                explicit_decision: Some(ExplicitDecision::Allow),
                data_root: None,
            };
            assert!(
                matches!(
                    evaluate_policy(&policy, &denied_input),
                    PolicyDecision::Deny {
                        rule_id: Some(ref rule_id),
                        ..
                    } if rule_id == "floor:protected_path"
                ),
                "denied spawn `{}` must remain blocked by floor:protected_path",
                denied_spawn.0
            );
        }
    }

    #[test]
    fn initial_terminal_input_enforces_terminal_input_blocked_and_ask_rules() {
        let mut policy =
            ProjectPolicy::default_for_project("proj-init-term-input", PermissionMode::Skip);
        policy.has_explicit_store_entry = true;
        policy.rules = vec![
            PolicyRule {
                id: "block-term-input-danger".to_string(),
                effect_class_prefix: "terminal.input".to_string(),
                target_contains: Some("danger".to_string()),
                scope: None,
                effect: RuleEffect::Blocked,
            },
            PolicyRule {
                id: "ask-term-input-review".to_string(),
                effect_class_prefix: "terminal.input".to_string(),
                target_contains: Some("review-me".to_string()),
                scope: None,
                effect: RuleEffect::Ask,
            },
        ];

        let blocked_spawn = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "process.spawn",
            exact_target: r#"{"shell":"pwsh.exe","command":"danger rm","cwd":"/tmp"}"#,
            scopes: &["initial_terminal_input".to_string()],
            requested_mode: Some(PermissionMode::Skip),
            explicit_decision: Some(ExplicitDecision::Allow),
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &blocked_spawn),
            PolicyDecision::Deny {
                rule_id: Some(ref id),
                ..
            } if id == "block-term-input-danger"
        ));

        let ask_spawn = PolicyEvalInput {
            exact_target: r#"{"shell":"pwsh.exe","command":"review-me","cwd":"/tmp"}"#,
            explicit_decision: None,
            ..blocked_spawn
        };
        assert!(matches!(
            evaluate_policy(&policy, &ask_spawn),
            PolicyDecision::RequireApproval { .. }
        ));

        let ask_approved = PolicyEvalInput {
            explicit_decision: Some(ExplicitDecision::Allow),
            ..ask_spawn
        };
        assert!(matches!(
            evaluate_policy(&policy, &ask_approved),
            PolicyDecision::Allow { .. }
        ));

        // process.spawn without initial_terminal_input is not matched by terminal.input rules.
        let bare_spawn = PolicyEvalInput {
            scopes: &[],
            ..blocked_spawn
        };
        assert!(matches!(
            evaluate_policy(&policy, &bare_spawn),
            PolicyDecision::Allow { .. }
        ));
    }

    #[test]
    fn h04_ripgrep_read_only_search_allowed_in_auto_but_not_bypassing_floors() {
        let mut policy = ProjectPolicy::default_for_project("proj-h04-rg", PermissionMode::Auto);
        policy.has_explicit_store_entry = true;

        let rg_target = r#"{"tool":"ripgrep","binary":"rg.exe","root":"/tmp/repo","searchType":"content","pattern":"hello"}"#;
        let in_ws_search = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "process.spawn",
            exact_target: rg_target,
            scopes: &["read_only_search".to_string()],
            requested_mode: Some(PermissionMode::Auto),
            explicit_decision: None,
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &in_ws_search),
            PolicyDecision::Allow { .. }
        ));

        // Non-ripgrep process.spawn with read_only_search scope MUST still require approval in Auto mode.
        let non_rg_spawn = PolicyEvalInput {
            exact_target: r#"{"tool":"bash","binary":"bash","root":"/tmp/repo"}"#,
            ..in_ws_search
        };
        assert!(matches!(
            evaluate_policy(&policy, &non_rg_spawn),
            PolicyDecision::RequireApproval { .. }
        ));

        // Manual mode STILL requires approval even for ripgrep read_only_search.
        let manual_search = PolicyEvalInput {
            requested_mode: Some(PermissionMode::Manual),
            ..in_ws_search
        };
        assert!(matches!(
            evaluate_policy(&policy, &manual_search),
            PolicyDecision::RequireApproval { .. }
        ));

        // Out-of-worktree search STILL requires critical-scope approval.
        let out_of_ws = PolicyEvalInput {
            scopes: &[
                "out_of_worktree_write".to_string(),
                "read_only_search".to_string(),
            ],
            ..in_ws_search
        };
        assert!(matches!(
            evaluate_policy(&policy, &out_of_ws),
            PolicyDecision::RequireApproval { .. }
        ));

        // Sensitive user path (~/.ssh) STILL triggers step 4b even with read_only_search.
        let sensitive_rg = PolicyEvalInput {
            exact_target: r#"{"tool":"ripgrep","root":"/home/alice/.ssh","pattern":"id_rsa"}"#,
            ..in_ws_search
        };
        assert!(matches!(
            evaluate_policy(&policy, &sensitive_rg),
            PolicyDecision::RequireApproval { .. }
        ));

        // Blocked rule still denies ripgrep search.
        policy.rules.push(PolicyRule {
            id: "deny-rg-spawn".to_string(),
            effect_class_prefix: "process.spawn".to_string(),
            target_contains: Some("ripgrep".to_string()),
            scope: None,
            effect: RuleEffect::Blocked,
        });
        assert!(matches!(
            evaluate_policy(&policy, &in_ws_search),
            PolicyDecision::Deny {
                rule_id: Some(ref id),
                ..
            } if id == "deny-rg-spawn"
        ));
    }

    #[test]
    fn brain_record_policy_respects_mode_critical_scopes_and_blocked_rules() {
        let mut policy = ProjectPolicy::default_for_project("proj", PermissionMode::Auto);
        let auto_eval = PolicyEvalInput {
            protocol_version: ProtocolVersion::V2,
            effect_class: "brain.record",
            exact_target: "brain://proj/k1",
            scopes: &[],
            requested_mode: Some(PermissionMode::Auto),
            explicit_decision: None,
            data_root: None,
        };
        assert!(matches!(
            evaluate_policy(&policy, &auto_eval),
            PolicyDecision::Allow { .. }
        ));

        let manual_eval = PolicyEvalInput {
            requested_mode: Some(PermissionMode::Manual),
            ..auto_eval
        };
        assert!(matches!(
            evaluate_policy(&policy, &manual_eval),
            PolicyDecision::RequireApproval { .. }
        ));

        let outside_mcp_eval = PolicyEvalInput {
            scopes: &["outside_mcp_write".to_string()],
            ..auto_eval
        };
        assert!(matches!(
            evaluate_policy(&policy, &outside_mcp_eval),
            PolicyDecision::RequireApproval { .. }
        ));

        policy.rules.push(PolicyRule {
            id: "deny-brain-record".to_string(),
            effect_class_prefix: "brain.record".to_string(),
            target_contains: None,
            scope: None,
            effect: RuleEffect::Blocked,
        });
        assert!(matches!(
            evaluate_policy(&policy, &auto_eval),
            PolicyDecision::Deny {
                rule_id: Some(ref id),
                ..
            } if id == "deny-brain-record"
        ));
    }
}
