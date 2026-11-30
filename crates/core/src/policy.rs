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

pub const MANDATORY_CRITICAL_SCOPES: [&str; 6] = [
    "out_of_worktree_write",
    "protected_ref_mutation",
    "unallowlisted_egress",
    "credential_store_access",
    "data_root_access",
    "outside_mcp_write",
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

pub fn evaluate_policy(policy: &ProjectPolicy, input: &PolicyEvalInput<'_>) -> PolicyDecision {
    evaluate_policy_impl(policy, input, false)
}

pub(crate) fn evaluate_policy_impl(
    policy: &ProjectPolicy,
    input: &PolicyEvalInput<'_>,
    skip_browser_floor: bool,
) -> PolicyDecision {
    // 1. Unconditional safety floor: protected data-root & browser hard blocks.
    if targets_data_root(input.exact_target, input.scopes, input.data_root) {
        return PolicyDecision::Deny {
            reason: "data_root_deny_floor".to_string(),
            rule_id: Some("floor:data_root".to_string()),
        };
    }
    if !skip_browser_floor && is_hard_blocked_browser_effect(input.effect_class, input.scopes) {
        return PolicyDecision::Deny {
            reason: "browser_hard_block_floor".to_string(),
            rule_id: Some("floor:browser".to_string()),
        };
    }

    // 2. Deny-overrides: a matching Blocked rule denies in EVERY mode (including Skip).
    for rule in &policy.rules {
        if rule.effect == RuleEffect::Blocked
            && rule.matches(input.effect_class, input.exact_target, input.scopes)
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

    // 5. Explicit human allow (when no Blocked rule matched above).
    if input.explicit_decision == Some(ExplicitDecision::Allow) {
        return PolicyDecision::Allow {
            reason: "explicit_allow".to_string(),
        };
    }

    // 6. Per-tool Ask rules take precedence over Allow rules / permissive modes.
    for rule in &policy.rules {
        if rule.effect == RuleEffect::Ask
            && rule.matches(input.effect_class, input.exact_target, input.scopes)
        {
            return PolicyDecision::RequireApproval {
                reason: format!("ask by rule `{}`", rule.id),
            };
        }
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
            if matches!(input.effect_class, "acp.fs.write" | "fs.write" | "fs.edit") {
                PolicyDecision::Allow {
                    reason: "mode_auto_workspace_write".to_string(),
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
                    evaluate_policy_impl(&policy, &input, false),
                    PolicyDecision::Deny {
                        rule_id: Some(ref rule_id),
                        ..
                    } if rule_id == "floor:browser"
                ),
                "hard-blocked browser class `{effect_class}` must be denied in Skip mode"
            );
            assert!(
                matches!(
                    evaluate_policy_impl(&policy, &input, true),
                    PolicyDecision::Allow { .. }
                ),
                "BRW-P02 mutation control: skipping browser floor must expose Skip bypass for `{effect_class}`"
            );
        }
    }
}
