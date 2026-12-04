#![forbid(unsafe_code)]

//! V-01 (`POL-03`, `ADR-008`, `PR-03`, `PR-12`) per-role model route pinning and
//! reviewer-vs-builder independence enforcement inside Core.

use std::time::{SystemTime, UNIX_EPOCH};

use zain_contracts::{
    FencingEpoch, RolePinListRequestPayload, RolePinListResponsePayload, RolePinSetRequestPayload,
    RolePinSetResponsePayload, RolePinVerifyIndependenceRequestPayload,
    RolePinVerifyIndependenceResponsePayload, RoleRoutePinWire,
};

use crate::effect_engine::{EffectError, validate_no_raw_secrets};
use crate::ledger::{LedgerStore, StoredRolePin};

pub const ALLOWED_MODEL_ROLES: [&str; 4] = ["builder", "reviewer", "planner", "synthesizer"];

const GEO_PREFIXES: [&str; 8] = ["us.", "eu.", "ap.", "ca.", "sa.", "me.", "af.", "global."];
const VENDOR_PREFIXES: [&str; 14] = [
    "anthropic.",
    "amazon.",
    "meta.",
    "mistral.",
    "deepseek.",
    "openai.",
    "google.",
    "cohere.",
    "ai21.",
    "xai.",
    "azure.",
    "qwen.",
    "nvidia.",
    "alibaba.",
];

/// Deterministic test-only mutation controls (`V-01` / `POL-03`). Zero production callers modify `STRICT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoleIndependenceMutationControls {
    pub skip_model_identity_check: bool,
}

impl RoleIndependenceMutationControls {
    pub const STRICT: Self = Self {
        skip_model_identity_check: false,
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

fn normalize_optional_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn validate_endpoint_url_safe(endpoint: Option<&str>) -> Result<(), EffectError> {
    let Some(raw) = endpoint else {
        return Ok(());
    };
    let trimmed = raw.trim();
    if let Some((_, rest)) = trimmed.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.contains('@') {
            return Err(EffectError::SecretBoundaryViolation(
                "endpoint_url must not contain embedded URL userinfo credentials".to_string(),
            ));
        }
    } else if trimmed.contains('@') {
        return Err(EffectError::SecretBoundaryViolation(
            "endpoint_url must not contain embedded userinfo credentials".to_string(),
        ));
    }
    for tail in [
        trimmed.split_once('?').map(|(_, q)| q),
        trimmed.split_once('#').map(|(_, f)| f),
    ]
    .into_iter()
    .flatten()
    {
        let lower_q = tail.to_ascii_lowercase();
        for needle in [
            "api_key=",
            "apikey=",
            "key=",
            "token=",
            "secret=",
            "password=",
            "access_token=",
        ] {
            if lower_q.contains(needle) {
                return Err(EffectError::SecretBoundaryViolation(
                    "endpoint_url must not carry raw secret query or fragment parameters"
                        .to_string(),
                ));
            }
        }
    }
    Ok(())
}

fn validate_pin_fields_no_secrets(
    project_id: &str,
    role: &str,
    route_id: &str,
    provider_family: &str,
    model_id: &str,
    endpoint_url: Option<&str>,
    account_ref: Option<&str>,
) -> Result<(), EffectError> {
    let mut fields: Vec<(&str, &str)> = vec![
        ("project_id", project_id),
        ("role", role),
        ("route_id", route_id),
        ("provider_family", provider_family),
        ("model_id", model_id),
    ];
    if let Some(url) = endpoint_url {
        fields.push(("endpoint_url", url));
    }
    if let Some(acct) = account_ref {
        fields.push(("account_ref", acct));
    }
    validate_no_raw_secrets(&fields, &[])?;
    validate_endpoint_url_safe(endpoint_url)?;
    if let Some(acct) = account_ref {
        let lower = acct.trim().to_ascii_lowercase();
        if lower.starts_with("sk-")
            || lower.starts_with("ghp_")
            || lower.starts_with("aiza")
            || lower.starts_with("akia")
            || lower.starts_with("bearer ")
        {
            return Err(EffectError::SecretBoundaryViolation(
                "account_ref must be an opaque reference or label, not a raw credential"
                    .to_string(),
            ));
        }
    }
    Ok(())
}

fn has_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn strip_revision_and_version_suffixes(mut s: String) -> String {
    if let Some((base, rev)) = s.rsplit_once('@')
        && !base.is_empty()
        && !rev.is_empty()
        && (rev == "latest" || rev.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
    {
        s = base.to_string();
    }
    if let Some((base, rev)) = s.rsplit_once(':')
        && !base.is_empty()
        && (rev == "latest" || has_ascii_digits(rev))
    {
        s = base.to_string();
    }
    s
}

fn strip_trailing_v_suffix(mut s: String) -> String {
    if let Some((base, ver)) = s.rsplit_once("-v")
        && base.contains('-')
        && has_ascii_digits(ver)
    {
        s = base.to_string();
    }
    s
}

fn strip_vendor_prefixes(mut s: String) -> String {
    for geo in GEO_PREFIXES {
        if let Some(after_geo) = s.strip_prefix(geo)
            && VENDOR_PREFIXES
                .iter()
                .any(|vendor| after_geo.starts_with(vendor))
        {
            s = after_geo.to_string();
            break;
        }
    }
    for vendor in VENDOR_PREFIXES {
        if let Some(rest) = s.strip_prefix(vendor)
            && !rest.is_empty()
        {
            s = rest.to_string();
            break;
        }
    }
    s
}

fn strip_trailing_date_suffix(mut s: String) -> String {
    let bytes = s.as_bytes();
    if bytes.len() > 11
        && bytes[bytes.len() - 11] == b'-'
        && bytes[bytes.len() - 10..bytes.len() - 6]
            .iter()
            .all(u8::is_ascii_digit)
        && bytes[bytes.len() - 6] == b'-'
        && bytes[bytes.len() - 5..bytes.len() - 3]
            .iter()
            .all(u8::is_ascii_digit)
        && bytes[bytes.len() - 3] == b'-'
        && bytes[bytes.len() - 2..].iter().all(u8::is_ascii_digit)
    {
        s.truncate(bytes.len() - 11);
        return s;
    }
    if bytes.len() > 9
        && bytes[bytes.len() - 9] == b'-'
        && bytes[bytes.len() - 8..].iter().all(u8::is_ascii_digit)
        && (s[bytes.len() - 8..].starts_with("20") || s[bytes.len() - 8..].starts_with("19"))
    {
        s.truncate(bytes.len() - 9);
    }
    s
}

fn normalize_digit_dots(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b'.'
            && idx > 0
            && idx + 1 < bytes.len()
            && bytes[idx - 1].is_ascii_digit()
            && bytes[idx + 1].is_ascii_digit()
        {
            out.push('-');
        } else {
            out.push(b as char);
        }
    }
    out
}

/// Canonicalizes provider prefixes, Bedrock region/version/Vertex `@` wrappers, date tags,
/// and digit dot/hyphen minor versions so equivalent models normalize identically (`POL-03`).
pub fn canonicalize_model_slug(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase().trim_end_matches('/').to_string();
    if let Some((_, tail)) = s.rsplit_once('/')
        && !tail.is_empty()
    {
        s = tail.to_string();
    }
    s = strip_revision_and_version_suffixes(s);
    s = strip_vendor_prefixes(s);
    s = strip_trailing_date_suffix(s);
    s = strip_trailing_v_suffix(s);
    s = strip_trailing_date_suffix(s);
    normalize_digit_dots(&s)
}

pub fn canonicalize_endpoint(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let without_trailing_slash = trimmed.trim_end_matches('/');
    if let Some((scheme, rest)) = without_trailing_slash.split_once("://") {
        if let Some((authority, path)) = rest.split_once('/') {
            let clean_path = path.trim_end_matches('/');
            if clean_path.is_empty() {
                Some(format!(
                    "{}://{}",
                    scheme.to_ascii_lowercase(),
                    authority.to_ascii_lowercase()
                ))
            } else {
                Some(format!(
                    "{}://{}/{}",
                    scheme.to_ascii_lowercase(),
                    authority.to_ascii_lowercase(),
                    clean_path
                ))
            }
        } else {
            Some(format!(
                "{}://{}",
                scheme.to_ascii_lowercase(),
                rest.to_ascii_lowercase()
            ))
        }
    } else {
        Some(without_trailing_slash.to_ascii_lowercase())
    }
}

fn validate_role(raw: &str) -> Result<&'static str, EffectError> {
    let norm = raw.trim().to_ascii_lowercase();
    ALLOWED_MODEL_ROLES
        .iter()
        .copied()
        .find(|allowed| *allowed == norm)
        .ok_or_else(|| {
            EffectError::InvalidInput(format!(
                "unsupported model role `{}`; expected one of builder, reviewer, planner, synthesizer",
                raw.trim()
            ))
        })
}

fn stored_to_wire(pin: StoredRolePin) -> RoleRoutePinWire {
    RoleRoutePinWire {
        project_id: pin.project_id,
        role: pin.role,
        route_id: pin.route_id,
        provider_family: pin.provider_family,
        model_id: pin.model_id,
        canonical_model: pin.canonical_model,
        endpoint_url: pin.endpoint_url,
        account_ref: pin.account_ref,
        updated_seq: pin.updated_seq,
    }
}

struct IndependenceOutcome {
    independent: bool,
    reason_code: &'static str,
    detail: String,
}

fn evaluate_pair_independence(
    builder: Option<&RoleRoutePinWire>,
    reviewer: Option<&RoleRoutePinWire>,
    controls: RoleIndependenceMutationControls,
) -> IndependenceOutcome {
    let (Some(b), Some(r)) = (builder, reviewer) else {
        return IndependenceOutcome {
            independent: false,
            reason_code: "POL03_MISSING_ROLE_PIN",
            detail: "both `builder` and `reviewer` role pins are required to verify POL-03 independence".to_string(),
        };
    };

    if b.route_id.trim().eq_ignore_ascii_case(r.route_id.trim()) {
        return IndependenceOutcome {
            independent: false,
            reason_code: "POL03_SAME_ROUTE_ID",
            detail: format!(
                "reviewer route `{}` must differ from builder route `{}` (`POL-03`)",
                r.route_id, b.route_id
            ),
        };
    }

    if !controls.skip_model_identity_check && b.canonical_model == r.canonical_model {
        return IndependenceOutcome {
            independent: false,
            reason_code: "POL03_SAME_MODEL_ACROSS_ACCOUNTS",
            detail: format!(
                "reviewer canonical model `{}` (`{}`) matches builder canonical model `{}` (`{}`) across routes/accounts (`POL-03`)",
                r.canonical_model, r.model_id, b.canonical_model, b.model_id
            ),
        };
    }

    IndependenceOutcome {
        independent: true,
        reason_code: "POL03_INDEPENDENT",
        detail: format!(
            "builder `{}` (`{}`) and reviewer `{}` (`{}`) satisfy POL-03 route and model independence",
            b.route_id, b.canonical_model, r.route_id, r.canonical_model
        ),
    }
}

pub fn set_role_pin(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &RolePinSetRequestPayload,
    principal: &str,
) -> Result<RolePinSetResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let role = validate_role(&payload.role)?;
    let route_id = require_nonempty_trimmed("route_id", &payload.route_id)?;
    let provider_family = require_nonempty_trimmed("provider_family", &payload.provider_family)?;
    let model_id = require_nonempty_trimmed("model_id", &payload.model_id)?;
    let endpoint_norm = canonicalize_endpoint(payload.endpoint_url.as_deref());
    let account_ref = normalize_optional_trimmed(payload.account_ref.as_deref());

    validate_pin_fields_no_secrets(
        project_id,
        role,
        route_id,
        provider_family,
        model_id,
        payload.endpoint_url.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        account_ref.as_deref(),
    )?;

    let canonical_model = canonicalize_model_slug(model_id);
    if canonical_model.is_empty() {
        return Err(EffectError::InvalidInput(
            "model_id canonicalized to an empty model identifier".to_string(),
        ));
    }

    let candidate = RoleRoutePinWire {
        project_id: project_id.to_string(),
        role: role.to_string(),
        route_id: route_id.to_string(),
        provider_family: provider_family.to_ascii_lowercase(),
        model_id: model_id.to_string(),
        canonical_model: canonical_model.clone(),
        endpoint_url: endpoint_norm.clone(),
        account_ref: account_ref.clone(),
        updated_seq: 0,
    };

    if role == "reviewer" {
        if let Some(existing_builder) = store.get_role_pin(project_id, "builder")?.map(stored_to_wire) {
            let outcome = evaluate_pair_independence(
                Some(&existing_builder),
                Some(&candidate),
                RoleIndependenceMutationControls::STRICT,
            );
            if !outcome.independent {
                return Err(EffectError::PolicyDenied(format!(
                    "{}: {}",
                    outcome.reason_code, outcome.detail
                )));
            }
        }
    } else if role == "builder"
        && let Some(existing_reviewer) = store.get_role_pin(project_id, "reviewer")?.map(stored_to_wire)
    {
        let outcome = evaluate_pair_independence(
            Some(&candidate),
            Some(&existing_reviewer),
            RoleIndependenceMutationControls::STRICT,
        );
        if !outcome.independent {
            return Err(EffectError::PolicyDenied(format!(
                "{}: {}",
                outcome.reason_code, outcome.detail
            )));
        }
    }

    let event_payload = serde_json::json!({
        "project_id": project_id,
        "role": role,
        "route_id": candidate.route_id,
        "provider_family": candidate.provider_family,
        "model_id": candidate.model_id,
        "canonical_model": candidate.canonical_model,
        "endpoint_url": candidate.endpoint_url,
        "account_ref": candidate.account_ref,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "role.pin.updated",
        project_id,
        format!("{project_id}:{role}"),
        principal,
        event_payload,
        now_millis(),
    )?;

    let pin = store
        .get_role_pin(project_id, role)?
        .map(stored_to_wire)
        .unwrap_or(RoleRoutePinWire {
            updated_seq: ledger_seq,
            ..candidate
        });

    Ok(RolePinSetResponsePayload {
        pin,
        ledger_seq,
        ledger_hash,
        fencing_epoch: fencing_epoch.get(),
    })
}

pub fn list_role_pins(
    store: &LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &RolePinListRequestPayload,
) -> Result<RolePinListResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let pins = store
        .get_role_pins(project_id)?
        .into_iter()
        .map(stored_to_wire)
        .collect();
    Ok(RolePinListResponsePayload {
        project_id: project_id.to_string(),
        pins,
        fencing_epoch: fencing_epoch.get(),
    })
}

#[allow(clippy::too_many_arguments)]
fn resolve_candidate_pin(
    store: &LedgerStore,
    project_id: &str,
    role: &'static str,
    route_id: Option<&str>,
    provider_family: Option<&str>,
    model_id: Option<&str>,
    endpoint_url: Option<&str>,
    account_ref: Option<&str>,
) -> Result<Option<RoleRoutePinWire>, EffectError> {
    let has_inline = route_id.is_some()
        || provider_family.is_some()
        || model_id.is_some()
        || endpoint_url.is_some()
        || account_ref.is_some();
    if !has_inline {
        return Ok(store.get_role_pin(project_id, role)?.map(stored_to_wire));
    }

    let r_id = require_nonempty_trimmed(&format!("{role}_route_id"), route_id.unwrap_or(""))?;
    let pf = require_nonempty_trimmed(
        &format!("{role}_provider_family"),
        provider_family.unwrap_or(""),
    )?;
    let m_id = require_nonempty_trimmed(&format!("{role}_model_id"), model_id.unwrap_or(""))?;
    let ep_norm = canonicalize_endpoint(endpoint_url);
    let acct_norm = normalize_optional_trimmed(account_ref);

    validate_pin_fields_no_secrets(
        project_id,
        role,
        r_id,
        pf,
        m_id,
        endpoint_url.map(str::trim).filter(|s| !s.is_empty()),
        acct_norm.as_deref(),
    )?;

    let canonical_model = canonicalize_model_slug(m_id);
    if canonical_model.is_empty() {
        return Err(EffectError::InvalidInput(format!(
            "{role}_model_id canonicalized to empty"
        )));
    }

    Ok(Some(RoleRoutePinWire {
        project_id: project_id.to_string(),
        role: role.to_string(),
        route_id: r_id.to_string(),
        provider_family: pf.to_ascii_lowercase(),
        model_id: m_id.to_string(),
        canonical_model,
        endpoint_url: ep_norm,
        account_ref: acct_norm,
        updated_seq: 0,
    }))
}

pub fn verify_role_independence(
    store: &LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &RolePinVerifyIndependenceRequestPayload,
) -> Result<RolePinVerifyIndependenceResponsePayload, EffectError> {
    verify_role_independence_with_controls(
        store,
        fencing_epoch,
        payload,
        RoleIndependenceMutationControls::STRICT,
    )
}

pub fn verify_role_independence_with_controls(
    store: &LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &RolePinVerifyIndependenceRequestPayload,
    controls: RoleIndependenceMutationControls,
) -> Result<RolePinVerifyIndependenceResponsePayload, EffectError> {
    let project_id = require_nonempty_trimmed("project_id", &payload.project_id)?;
    let builder_pin = resolve_candidate_pin(
        store,
        project_id,
        "builder",
        payload.builder_route_id.as_deref(),
        payload.builder_provider_family.as_deref(),
        payload.builder_model_id.as_deref(),
        payload.builder_endpoint_url.as_deref(),
        payload.builder_account_ref.as_deref(),
    )?;
    let reviewer_pin = resolve_candidate_pin(
        store,
        project_id,
        "reviewer",
        payload.reviewer_route_id.as_deref(),
        payload.reviewer_provider_family.as_deref(),
        payload.reviewer_model_id.as_deref(),
        payload.reviewer_endpoint_url.as_deref(),
        payload.reviewer_account_ref.as_deref(),
    )?;

    let mut outcome = evaluate_pair_independence(builder_pin.as_ref(), reviewer_pin.as_ref(), controls);
    // [P0]-2 defense-in-depth: inline candidates passed alongside existing stored Core pins
    // cannot weaken/shadow persisted role bindings (`POL03_ROLE_PIN_MISMATCH`).
    if outcome.independent {
        for (role_label, cand_opt) in [("builder", builder_pin.as_ref()), ("reviewer", reviewer_pin.as_ref())] {
            if let (Some(stored), Some(cand)) = (store.get_role_pin(project_id, role_label)?, cand_opt) {
                if !stored.route_id.eq_ignore_ascii_case(&cand.route_id)
                    || !stored.provider_family.eq_ignore_ascii_case(&cand.provider_family)
                    || stored.canonical_model != cand.canonical_model
                {
                    outcome = IndependenceOutcome {
                        independent: false,
                        reason_code: "POL03_ROLE_PIN_MISMATCH",
                        detail: format!(
                            "inline {role_label} candidate `{}` ({}) conflicts with stored Core {role_label} role pin `{}` ({})",
                            cand.route_id, cand.canonical_model, stored.route_id, stored.canonical_model
                        ),
                    };
                    break;
                }
            }
        }
    }
    Ok(RolePinVerifyIndependenceResponsePayload {
        project_id: project_id.to_string(),
        independent: outcome.independent,
        reason_code: outcome.reason_code.to_string(),
        detail: outcome.detail,
        builder_pin,
        reviewer_pin,
        fencing_epoch: fencing_epoch.get(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_model_slug_normalizes_provider_bedrock_and_date_aliases() {
        assert_eq!(
            canonicalize_model_slug("us.anthropic.claude-sonnet-4-6-v1:0"),
            "claude-sonnet-4-6"
        );
        assert_eq!(
            canonicalize_model_slug("anthropic.claude-sonnet-4-6-v1:latest"),
            "claude-sonnet-4-6"
        );
        assert_eq!(
            canonicalize_model_slug("anthropic/claude-sonnet-4.6/"),
            "claude-sonnet-4-6"
        );
        assert_eq!(
            canonicalize_model_slug("claude-sonnet-4-6@20260301"),
            "claude-sonnet-4-6"
        );
        assert_eq!(
            canonicalize_model_slug("claude-sonnet-4-6-20260301"),
            "claude-sonnet-4-6"
        );
        assert_eq!(canonicalize_model_slug("openai/gpt-5.4"), "gpt-5-4");
        assert_eq!(canonicalize_model_slug("openai/gpt-5.4/"), "gpt-5-4");
        assert_eq!(canonicalize_model_slug("gpt-5.4-20260101"), "gpt-5-4");
        assert_eq!(
            canonicalize_model_slug("models/gemini-2.5-pro"),
            "gemini-2-5-pro"
        );
        assert_eq!(
            canonicalize_model_slug("gemini-2.5-pro@001"),
            "gemini-2-5-pro"
        );
        assert_eq!(
            canonicalize_model_slug("deepseek/deepseek-v3"),
            "deepseek-v3"
        );
    }
}
