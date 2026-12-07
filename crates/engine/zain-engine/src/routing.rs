//! Pure advisory provider failover & ranking engine backed by `zain-provider-core`.
//!
//! Security boundary:
//! - Zero HTTP clients, zero OS network calls, zero stored credentials.
//! - Returns advisory recommendations (`advisory_only: true`) plus an ordered candidate
//!   ranking so `apps/server` (`ModelRouteGate` / `Z-11` / `POL-03`) remains the sole
//!   authoritative gate before any external model route is used.

use serde::{Deserialize, Serialize};
use zain_provider_core::ModelRoute;
use zain_provider_core::failover::{FailoverDecision, classify_failover_error_message};
use zain_provider_core::fallback_pick::{
    FallbackPickOptions, error_looks_like_credential_failure, pick_next_fallback_route_with_options,
    rank_fallback_routes,
};
use zain_provider_core::retry_after::{retry_after, retry_after_body_delay};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AdvisoryCandidateInput {
    pub route_id: String,
    pub model: String,
    pub provider: String,
    pub api_method: String,
    pub available: bool,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FailoverRecommendRequest {
    pub error_message: String,
    pub current_model: String,
    pub current_provider: String,
    #[serde(default)]
    pub current_api_method: String,
    #[serde(default)]
    pub retry_after_header: Option<String>,
    #[serde(default)]
    pub retry_after_body: Option<String>,
    #[serde(default)]
    pub pool_members: Vec<String>,
    pub candidates: Vec<AdvisoryCandidateInput>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct FailoverRecommendation {
    pub advisory_only: bool,
    pub decision: String,
    pub should_failover: bool,
    pub mark_unavailable: bool,
    pub credential_failure: bool,
    pub retry_after_secs: Option<u64>,
    pub recommended_index: Option<usize>,
    pub recommended_route_id: Option<String>,
    pub ranked_route_ids: Vec<String>,
}

fn decision_str(decision: FailoverDecision) -> &'static str {
    match decision {
        FailoverDecision::None => "none",
        FailoverDecision::RetryNextProvider => "retry_next_provider",
        FailoverDecision::RetryAndMarkUnavailable => "retry_and_mark_unavailable",
    }
}

pub fn recommend_failover(req: &FailoverRecommendRequest) -> FailoverRecommendation {
    let decision = classify_failover_error_message(&req.error_message);
    let credential_failure = error_looks_like_credential_failure(&req.error_message);

    let retry_after_secs = req
        .retry_after_header
        .as_deref()
        .and_then(retry_after)
        .map(|hint| hint.remaining().as_secs_f64().ceil() as u64)
        .or_else(|| {
            req.retry_after_body
                .as_deref()
                .and_then(retry_after_body_delay)
                .map(|dur| dur.as_secs())
        });

    let routes: Vec<ModelRoute> = req
        .candidates
        .iter()
        .map(|candidate| ModelRoute {
            model: candidate.model.clone(),
            provider: candidate.provider.clone(),
            api_method: candidate.api_method.clone(),
            available: candidate.available,
            detail: candidate.detail.clone(),
            cheapness: None,
            usage: None,
        })
        .collect();

    let options = FallbackPickOptions { credential_failure };
    let ranked_indices = rank_fallback_routes(
        &routes,
        &req.current_model,
        &req.current_provider,
        &req.current_api_method,
        options,
        &req.pool_members,
    );

    let ranked_route_ids: Vec<String> = ranked_indices
        .iter()
        .filter_map(|&idx| req.candidates.get(idx).map(|c| c.route_id.clone()))
        .collect();

    let recommended_index = ranked_indices.first().copied().or_else(|| {
        pick_next_fallback_route_with_options(
            &routes,
            &req.current_model,
            &req.current_provider,
            &req.current_api_method,
            options,
        )
    });

    let recommended_route_id = recommended_index
        .and_then(|idx| req.candidates.get(idx))
        .map(|c| c.route_id.clone());

    FailoverRecommendation {
        advisory_only: true,
        decision: decision_str(decision).to_string(),
        should_failover: decision.should_failover(),
        mark_unavailable: decision.should_mark_provider_unavailable(),
        credential_failure,
        retry_after_secs,
        recommended_index,
        recommended_route_id,
        ranked_route_ids,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_failure_skips_same_credential_siblings() {
        let req = FailoverRecommendRequest {
            error_message:
                "Claude OAuth refresh token was previously rejected by Anthropic (401 Unauthorized)"
                    .to_string(),
            current_model: "claude-sonnet-4-5".to_string(),
            current_provider: "Anthropic".to_string(),
            current_api_method: "claude-oauth".to_string(),
            retry_after_header: None,
            retry_after_body: None,
            pool_members: Vec::new(),
            candidates: vec![
                AdvisoryCandidateInput {
                    route_id: "hosted:claude-oauth-opus".to_string(),
                    model: "claude-opus-4-6".to_string(),
                    provider: "Anthropic".to_string(),
                    api_method: "claude-oauth".to_string(),
                    available: true,
                    detail: String::new(),
                },
                AdvisoryCandidateInput {
                    route_id: "hosted:anthropic-api".to_string(),
                    model: "claude-opus-5-5".to_string(),
                    provider: "Anthropic".to_string(),
                    api_method: "anthropic-api-key".to_string(),
                    available: true,
                    detail: String::new(),
                },
                AdvisoryCandidateInput {
                    route_id: "hosted:openai-oauth".to_string(),
                    model: "gpt-5.4".to_string(),
                    provider: "OpenAI".to_string(),
                    api_method: "openai-oauth".to_string(),
                    available: true,
                    detail: String::new(),
                },
            ],
        };

        let rec = recommend_failover(&req);
        assert!(rec.advisory_only);
        assert!(rec.credential_failure);
        assert_eq!(rec.recommended_route_id.as_deref(), Some("hosted:anthropic-api"));
        assert!(!rec.ranked_route_ids.contains(&"hosted:claude-oauth-opus".to_string()));
    }
}
