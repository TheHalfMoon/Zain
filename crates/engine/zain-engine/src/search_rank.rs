//! Pure-Rust fuzzy reranking (`zain-fuzzy`) and memory payload normalization (`zain-memory-types`).
//!
//! Security boundary:
//! - Enforces strict input size bounds (`MAX_FUZZY_CANDIDATES`, `MAX_FUZZY_QUERY_CHARS`,
//!   `MAX_FUZZY_TEXT_CHARS`) to prevent O(|pat|*|hay|) DP CPU/memory DoS.
//! - Operates strictly in-memory with zero workspace FS reads or SQLite/network I/O.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use zain_fuzzy::{fuzzy_match, fuzzy_score};
use zain_memory_types::{MemoryCategory, TrustLevel, normalize_memory_search_text};

pub const MAX_FUZZY_CANDIDATES: usize = 500;
pub const MAX_FUZZY_QUERY_CHARS: usize = 128;
pub const MAX_FUZZY_TEXT_CHARS: usize = 512;
pub const MAX_RANKED_HITS: usize = 200;

pub const MAX_MEMORY_CONTENT_CHARS: usize = 32_768;
pub const MAX_MEMORY_TAGS: usize = 32;
pub const MAX_MEMORY_TAG_CHARS: usize = 64;
pub const MAX_MEMORY_CATEGORY_CHARS: usize = 64;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FuzzyCandidateInput {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub secondary: Option<String>,
    #[serde(default)]
    pub base_score: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FuzzyRankRequest {
    pub query: String,
    #[serde(default)]
    pub limit: Option<usize>,
    pub candidates: Vec<FuzzyCandidateInput>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct FuzzyRankedHit {
    pub id: String,
    pub text: String,
    pub fuzzy_score: i32,
    pub combined_score: f64,
    pub positions: Vec<usize>,
}

pub fn rank_candidates_fuzzy(
    query: &str,
    candidates: &[FuzzyCandidateInput],
    limit: Option<usize>,
) -> Result<Vec<FuzzyRankedHit>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("fuzzy_rank query cannot be empty".to_string());
    }
    if trimmed.chars().count() > MAX_FUZZY_QUERY_CHARS {
        return Err(format!(
            "fuzzy_rank query exceeds MAX_FUZZY_QUERY_CHARS ({MAX_FUZZY_QUERY_CHARS})"
        ));
    }
    if limit == Some(0) {
        return Err("fuzzy_rank limit must be >= 1".to_string());
    }
    if candidates.len() > MAX_FUZZY_CANDIDATES {
        return Err(format!(
            "fuzzy_rank candidates exceed MAX_FUZZY_CANDIDATES ({MAX_FUZZY_CANDIDATES})"
        ));
    }
    for (idx, candidate) in candidates.iter().enumerate() {
        if candidate.text.chars().count() > MAX_FUZZY_TEXT_CHARS {
            return Err(format!(
                "fuzzy_rank candidate[{idx}].text exceeds MAX_FUZZY_TEXT_CHARS ({MAX_FUZZY_TEXT_CHARS})"
            ));
        }
        if candidate
            .secondary
            .as_ref()
            .is_some_and(|sec| sec.chars().count() > MAX_FUZZY_TEXT_CHARS)
        {
            return Err(format!(
                "fuzzy_rank candidate[{idx}].secondary exceeds MAX_FUZZY_TEXT_CHARS ({MAX_FUZZY_TEXT_CHARS})"
            ));
        }
    }

    let cap = limit.unwrap_or(20).clamp(1, MAX_RANKED_HITS);

    let mut scored: Vec<(usize, i32, f64)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(idx, candidate)| {
            let primary_score = fuzzy_score(trimmed, &candidate.text);
            let secondary_score = candidate
                .secondary
                .as_deref()
                .and_then(|sec| fuzzy_score(trimmed, sec))
                .map(|s| s - 4);
            let best = match (primary_score, secondary_score) {
                (Some(a), Some(b)) => a.max(b),
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => return None,
            };
            let base = candidate
                .base_score
                .filter(|v| v.is_finite())
                .unwrap_or(0.0);
            let combined = (best as f64) + base;
            Some((idx, best, combined))
        })
        .collect();

    scored.sort_by(|a, b| {
        b.2.total_cmp(&a.2)
            .then_with(|| candidates[a.0].id.cmp(&candidates[b.0].id))
    });
    scored.truncate(cap);

    Ok(scored
        .into_iter()
        .map(|(idx, score, combined)| {
            let candidate = &candidates[idx];
            let positions = fuzzy_match(trimmed, &candidate.text)
                .map(|m| m.positions)
                .unwrap_or_default();
            FuzzyRankedHit {
                id: candidate.id.clone(),
                text: candidate.text.clone(),
                fuzzy_score: score,
                combined_score: combined,
                positions,
            }
        })
        .collect())
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MemoryNormalizeRequest {
    pub content: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub trust: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct NormalizedMemoryPayload {
    pub content: String,
    pub category: String,
    pub trust: String,
    pub tags: Vec<String>,
    pub search_text: String,
}

fn parse_category(raw: Option<&str>) -> MemoryCategory {
    let norm = raw.unwrap_or("fact").trim().to_ascii_lowercase();
    match norm.as_str() {
        "correction" => MemoryCategory::Correction,
        "preference" => MemoryCategory::Preference,
        "fact" | "" => MemoryCategory::Fact,
        "entity" => MemoryCategory::Entity,
        other => MemoryCategory::Custom(other.to_string()),
    }
}

fn category_label(cat: &MemoryCategory) -> String {
    match cat {
        MemoryCategory::Correction => "correction".to_string(),
        MemoryCategory::Preference => "preference".to_string(),
        MemoryCategory::Fact => "fact".to_string(),
        MemoryCategory::Entity => "entity".to_string(),
        MemoryCategory::Custom(val) => val.clone(),
    }
}

fn parse_trust(raw: Option<&str>) -> TrustLevel {
    match raw.unwrap_or("medium").trim().to_ascii_lowercase().as_str() {
        "high" => TrustLevel::High,
        "low" => TrustLevel::Low,
        _ => TrustLevel::Medium,
    }
}

fn trust_label(trust: TrustLevel) -> &'static str {
    match trust {
        TrustLevel::High => "high",
        TrustLevel::Medium => "medium",
        TrustLevel::Low => "low",
    }
}

pub fn normalize_memory_payload(
    input: &MemoryNormalizeRequest,
) -> Result<NormalizedMemoryPayload, String> {
    let content = input.content.trim().to_string();
    if content.is_empty() {
        return Err("memory content cannot be empty".to_string());
    }
    if content.chars().count() > MAX_MEMORY_CONTENT_CHARS {
        return Err(format!(
            "memory content exceeds MAX_MEMORY_CONTENT_CHARS ({MAX_MEMORY_CONTENT_CHARS})"
        ));
    }
    if input
        .category
        .as_ref()
        .is_some_and(|c| c.trim().chars().count() > MAX_MEMORY_CATEGORY_CHARS)
    {
        return Err(format!(
            "memory category exceeds MAX_MEMORY_CATEGORY_CHARS ({MAX_MEMORY_CATEGORY_CHARS})"
        ));
    }
    if input.tags.len() > MAX_MEMORY_TAGS {
        return Err(format!(
            "memory tags exceed MAX_MEMORY_TAGS ({MAX_MEMORY_TAGS})"
        ));
    }

    let mut seen_tags = HashSet::new();
    let mut tags = Vec::new();
    for raw_tag in &input.tags {
        let normalized = raw_tag.trim().to_ascii_lowercase();
        if normalized.chars().count() > MAX_MEMORY_TAG_CHARS {
            return Err(format!(
                "memory tag exceeds MAX_MEMORY_TAG_CHARS ({MAX_MEMORY_TAG_CHARS})"
            ));
        }
        if !normalized.is_empty() && seen_tags.insert(normalized.clone()) {
            tags.push(normalized);
        }
    }

    let category = parse_category(input.category.as_deref());
    let trust = parse_trust(input.trust.as_deref());
    let search_text = normalize_memory_search_text(&content, &tags);

    Ok(NormalizedMemoryPayload {
        content,
        category: category_label(&category),
        trust: trust_label(trust).to_string(),
        tags,
        search_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_ranks_typo_query_and_enforces_bounds_fail_closed() {
        let candidates = vec![
            FuzzyCandidateInput {
                id: "other".to_string(),
                text: "AppConfig.ts".to_string(),
                secondary: None,
                base_score: None,
            },
            FuzzyCandidateInput {
                id: "target".to_string(),
                text: "NativeEngineService.ts".to_string(),
                secondary: Some("apps/server/src/nativeEngine".to_string()),
                base_score: None,
            },
        ];
        let hits = rank_candidates_fuzzy("ntvEngnSrv", &candidates, Some(5)).unwrap();
        assert_eq!(hits[0].id, "target");
        assert!(!hits[0].positions.is_empty());

        // Reject empty query, zero limit, and oversized text/query
        assert!(rank_candidates_fuzzy("  ", &candidates, Some(5)).is_err());
        assert!(rank_candidates_fuzzy("abc", &candidates, Some(0)).is_err());
        assert!(rank_candidates_fuzzy(&"a".repeat(200), &candidates, Some(5)).is_err());
        assert!(
            rank_candidates_fuzzy(
                "abc",
                &[FuzzyCandidateInput {
                    id: "big".to_string(),
                    text: "a".repeat(600),
                    secondary: None,
                    base_score: None,
                }],
                Some(5),
            )
            .is_err()
        );

        let normalized = normalize_memory_payload(&MemoryNormalizeRequest {
            content: "  Prefer DeskGate mediation  ".to_string(),
            category: Some("Preference".to_string()),
            trust: Some("HIGH".to_string()),
            tags: vec![
                "Security".to_string(),
                "security".to_string(),
                " ".to_string(),
            ],
        })
        .unwrap();
        assert_eq!(normalized.category, "preference");
        assert_eq!(normalized.trust, "high");
        assert_eq!(normalized.tags, vec!["security"]);
        assert!(normalized.search_text.contains("deskgate"));

        assert!(
            normalize_memory_payload(&MemoryNormalizeRequest {
                content: "   ".to_string(),
                category: None,
                trust: None,
                tags: Vec::new(),
            })
            .is_err()
        );
        assert!(
            normalize_memory_payload(&MemoryNormalizeRequest {
                content: "ok".to_string(),
                category: Some("x".repeat(80)),
                trust: None,
                tags: Vec::new(),
            })
            .is_err()
        );
    }
}
