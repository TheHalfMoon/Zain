//! Deterministic context-window estimation & compaction backed by `zain-compaction`.
//!
//! Security invariants:
//! - Non-evictable Core mediation anchors (`[CORE_EFFECT]`, `[PLAN_INVARIANT]`, and
//!   `dispatch_id` + `fencing_epoch` markers) extracted from evicted history MUST be
//!   preserved verbatim across single and repeated compactions.
//! - Repeated compactions strip prior summary wrappers cleanly so `history[0]` cannot grow
//!   unboundedly or nest summary headers.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Instant;
use zain_compaction::{
    DEFAULT_TOKEN_BUDGET, RECENT_TURNS_TO_KEEP, build_emergency_summary_text,
    compacted_summary_text_block, estimate_compaction_tokens, extract_non_evictable_anchors,
    message_char_count, safe_compaction_cutoff,
};
use zain_harness_api::HistoryMessage;
use zain_message_types::{ContentBlock, Message, Role};

const SUMMARY_HEADER_PREFIX: &str = "## Previous Conversation Summary";
const ANCHORS_SECTION_HEADER: &str = "[NON_EVICTABLE_ANCHORS]";
const MAX_PRESERVED_ANCHORS: usize = 32;
const MAX_ANCHOR_LINE_CHARS: usize = 512;
const MAX_PRIOR_SUMMARY_PROSE_CHARS: usize = 2_048;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ContextStatusSnapshot {
    pub tokens_estimate: usize,
    pub effective_budget: usize,
    pub utilization_pct: f64,
    pub message_count: usize,
    pub compaction_count: u64,
    pub anchor_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_input_tokens: Option<u64>,
    #[serde(default)]
    pub total_output_tokens: u64,
    #[serde(default)]
    pub total_cache_read_tokens: u64,
    #[serde(default)]
    pub total_cache_creation_tokens: u64,
    #[serde(default)]
    pub auto_compact_recommended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompactionOutcome {
    pub compacted: bool,
    pub tokens_before: usize,
    pub tokens_after: usize,
    pub dropped_messages: usize,
    pub kept_messages: usize,
    pub preserved_anchors: usize,
    pub duration_ms: f64,
    pub summary_preview: String,
}

pub fn effective_budget_for(max_context_tokens: Option<usize>) -> usize {
    max_context_tokens
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_TOKEN_BUDGET)
}

/// Convert `HistoryMessage` rows into `zain_message_types::Message` blocks plus a
/// parallel map of the owning `history` index for each emitted message.
/// For `role == "tool"` rows with `tool: Some(...)`, a matching synthetic `ToolUse`
/// message is emitted immediately before `ToolResult` so `safe_compaction_cutoff`
/// never orphans a recent tool result and deadlocks compaction.
fn history_to_indexed_messages(history: &[HistoryMessage]) -> (Vec<Message>, Vec<usize>) {
    let mut messages = Vec::with_capacity(history.len());
    let mut history_indices = Vec::with_capacity(history.len());

    for (idx, row) in history.iter().enumerate() {
        match row.role.as_str() {
            "assistant" => {
                messages.push(Message {
                    role: Role::Assistant,
                    content: vec![ContentBlock::Text {
                        text: row.content.clone(),
                        cache_control: None,
                    }]
                    .into(),
                    timestamp: None,
                    tool_duration_ms: None,
                });
                history_indices.push(idx);
            }
            "tool" => {
                if let Some(ref tool) = row.tool {
                    messages.push(Message {
                        role: Role::Assistant,
                        content: vec![ContentBlock::ToolUse {
                            id: tool.id.clone(),
                            name: tool.name.clone(),
                            input: tool.input.clone(),
                            thought_signature: None,
                        }]
                        .into(),
                        timestamp: None,
                        tool_duration_ms: None,
                    });
                    history_indices.push(idx);

                    messages.push(Message {
                        role: Role::User,
                        content: vec![ContentBlock::ToolResult {
                            tool_use_id: tool.id.clone(),
                            content: row.content.clone(),
                            is_error: None,
                        }]
                        .into(),
                        timestamp: None,
                        tool_duration_ms: None,
                    });
                    history_indices.push(idx);
                } else {
                    messages.push(Message {
                        role: Role::User,
                        content: vec![ContentBlock::Text {
                            text: row.content.clone(),
                            cache_control: None,
                        }]
                        .into(),
                        timestamp: None,
                        tool_duration_ms: None,
                    });
                    history_indices.push(idx);
                }
            }
            _ => {
                messages.push(Message {
                    role: Role::User,
                    content: vec![ContentBlock::Text {
                        text: row.content.clone(),
                        cache_control: None,
                    }]
                    .into(),
                    timestamp: None,
                    tool_duration_ms: None,
                });
                history_indices.push(idx);
            }
        }
    }

    (messages, history_indices)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ContextUsageCounters {
    pub actual_input_tokens: Option<u64>,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_creation_tokens: u64,
}

pub fn inspect_context(
    history: &[HistoryMessage],
    max_context_tokens: Option<usize>,
    compaction_count: u64,
) -> ContextStatusSnapshot {
    inspect_context_with_usage(
        history,
        max_context_tokens,
        compaction_count,
        ContextUsageCounters::default(),
    )
}

pub fn inspect_context_with_usage(
    history: &[HistoryMessage],
    max_context_tokens: Option<usize>,
    compaction_count: u64,
    usage: ContextUsageCounters,
) -> ContextStatusSnapshot {
    let effective_budget = effective_budget_for(max_context_tokens);
    let (messages, _) = history_to_indexed_messages(history);
    let total_chars: usize = messages.iter().map(message_char_count).sum();
    let tokens_estimate = estimate_compaction_tokens(None, total_chars, effective_budget);
    let anchors = collect_unique_anchors(&messages);
    let measured_tokens = usage.actual_input_tokens.unwrap_or(tokens_estimate as u64);
    let utilization_pct = if effective_budget == 0 {
        0.0
    } else {
        (measured_tokens as f64 / effective_budget as f64) * 100.0
    };
    let auto_compact_recommended = utilization_pct >= 80.0;

    ContextStatusSnapshot {
        tokens_estimate,
        effective_budget,
        utilization_pct,
        message_count: history.len(),
        compaction_count,
        anchor_count: anchors.len(),
        actual_input_tokens: usage.actual_input_tokens,
        total_output_tokens: usage.total_output_tokens,
        total_cache_read_tokens: usage.total_cache_read_tokens,
        total_cache_creation_tokens: usage.total_cache_creation_tokens,
        auto_compact_recommended,
    }
}

fn anchor_block_text(block: &ContentBlock) -> Option<&str> {
    match block {
        ContentBlock::Text { text, .. } => Some(text.as_str()),
        ContentBlock::ToolResult { content, .. } => Some(content.as_str()),
        _ => None,
    }
}

fn push_bounded_anchor(seen: &mut HashSet<String>, out: &mut Vec<String>, raw_line: &str) {
    if out.len() >= MAX_PRESERVED_ANCHORS {
        return;
    }
    let single_line = raw_line
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if single_line.is_empty() {
        return;
    }
    let bounded: String = single_line.chars().take(MAX_ANCHOR_LINE_CHARS).collect();
    if seen.insert(bounded.clone()) {
        out.push(bounded);
    }
}

/// Extract prior summary prose (without recursive wrappers) and existing anchor bullet lines
/// when `msg` is a previously compacted summary block.
fn unwrap_previous_compacted_summary(raw: &str) -> Option<(String, Vec<String>)> {
    let trimmed = raw.trim();
    if !trimmed.starts_with(SUMMARY_HEADER_PREFIX) {
        return None;
    }
    let body = trimmed
        .strip_prefix(SUMMARY_HEADER_PREFIX)
        .unwrap_or(trimmed)
        .trim()
        .trim_end_matches("---")
        .trim();

    let (prose_raw, anchors_section) = match body.split_once(ANCHORS_SECTION_HEADER) {
        Some((before, after)) => (before.trim(), Some(after)),
        None => (body, None),
    };

    let mut prior_anchors = Vec::new();
    if let Some(section) = anchors_section {
        for line in section.lines() {
            let clean = line.trim().strip_prefix("- ").unwrap_or(line.trim()).trim();
            if !clean.is_empty() && clean != "---" {
                prior_anchors.push(clean.to_string());
            }
        }
    }

    // Keep only recent summary prose lines, dropping repeated "[Emergency compaction]" boilerplate.
    let kept_prose_lines: Vec<&str> = prose_raw
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.starts_with("**[Emergency compaction]**:")
                && *line != "---"
        })
        .collect();
    let prose_bounded: String = kept_prose_lines
        .join("\n")
        .chars()
        .take(MAX_PRIOR_SUMMARY_PROSE_CHARS)
        .collect();

    Some((prose_bounded, prior_anchors))
}

fn collect_unique_anchors(messages: &[Message]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut anchor_lines = Vec::new();

    for (idx, msg) in messages.iter().enumerate() {
        if idx == 0
            && msg.content.len() == 1
            && let Some(ContentBlock::Text { text, .. }) = msg.content.first()
            && let Some((_, prior_anchors)) = unwrap_previous_compacted_summary(text)
        {
            for item in prior_anchors {
                push_bounded_anchor(&mut seen, &mut anchor_lines, &item);
            }
            continue;
        }
        let extracted = extract_non_evictable_anchors(std::slice::from_ref(msg));
        for block in extracted {
            if let Some(raw_text) = anchor_block_text(&block) {
                for line in raw_text.lines() {
                    let trimmed = line.trim();
                    if trimmed.contains("[CORE_EFFECT]")
                        || trimmed.contains("[PLAN_INVARIANT]")
                        || (trimmed.contains("dispatch_id") && trimmed.contains("fencing_epoch"))
                    {
                        push_bounded_anchor(&mut seen, &mut anchor_lines, trimmed);
                    }
                }
            }
        }
    }

    anchor_lines
}

pub fn compact_history(
    history: &mut Vec<HistoryMessage>,
    max_context_tokens: Option<usize>,
    keep_recent: Option<usize>,
) -> CompactionOutcome {
    let started = Instant::now();
    let effective_budget = effective_budget_for(max_context_tokens);
    let keep = keep_recent.unwrap_or(RECENT_TURNS_TO_KEEP).max(1);

    let (messages, history_indices) = history_to_indexed_messages(history);
    let chars_before: usize = messages.iter().map(message_char_count).sum();
    let tokens_before = estimate_compaction_tokens(None, chars_before, effective_budget);

    if history.len() <= keep {
        return CompactionOutcome {
            compacted: false,
            tokens_before,
            tokens_after: tokens_before,
            dropped_messages: 0,
            kept_messages: history.len(),
            preserved_anchors: 0,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
            summary_preview: String::new(),
        };
    }

    let target_history_cutoff = history.len().saturating_sub(keep);
    let initial_msg_cutoff = history_indices
        .iter()
        .position(|&h_idx| h_idx >= target_history_cutoff)
        .unwrap_or(messages.len());
    let msg_cutoff = safe_compaction_cutoff(&messages, initial_msg_cutoff);
    if msg_cutoff == 0 || msg_cutoff >= messages.len() {
        return CompactionOutcome {
            compacted: false,
            tokens_before,
            tokens_after: tokens_before,
            dropped_messages: 0,
            kept_messages: history.len(),
            preserved_anchors: 0,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
            summary_preview: String::new(),
        };
    }

    // Align back cleanly to the HistoryMessage boundary so split_off never splits a tool row.
    let history_cutoff = history_indices[msg_cutoff];
    if history_cutoff == 0 {
        return CompactionOutcome {
            compacted: false,
            tokens_before,
            tokens_after: tokens_before,
            dropped_messages: 0,
            kept_messages: history.len(),
            preserved_anchors: 0,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
            summary_preview: String::new(),
        };
    }

    let dropped_slice = &messages[..msg_cutoff];
    let anchor_lines = collect_unique_anchors(dropped_slice);

    let prior_prose = messages
        .first()
        .and_then(|m| m.content.first())
        .and_then(|b| match b {
            ContentBlock::Text { text, .. } => unwrap_previous_compacted_summary(text),
            _ => None,
        })
        .map(|(prose, _)| prose)
        .filter(|prose| !prose.is_empty());

    let uncondensed_slice = if prior_prose.is_some() && dropped_slice.len() > 1 {
        &dropped_slice[1..]
    } else {
        dropped_slice
    };

    let mut summary_body = build_emergency_summary_text(
        prior_prose.as_deref(),
        history_cutoff,
        tokens_before as u64,
        effective_budget,
        uncondensed_slice,
    );
    if !anchor_lines.is_empty() {
        summary_body.push_str("\n\n");
        summary_body.push_str(ANCHORS_SECTION_HEADER);
        summary_body.push('\n');
        for line in &anchor_lines {
            summary_body.push_str("- ");
            summary_body.push_str(line);
            summary_body.push('\n');
        }
    }

    let compacted_block = compacted_summary_text_block(&summary_body);
    let summary_preview: String = compacted_block.chars().take(240).collect();

    let kept_tail = history.split_off(history_cutoff);
    history.clear();
    history.push(HistoryMessage {
        response_stats: None,
        role: "assistant".to_string(),
        content: compacted_block,
        tool: None,
    });
    history.extend(kept_tail);

    let (after_messages, _) = history_to_indexed_messages(history);
    let chars_after: usize = after_messages.iter().map(message_char_count).sum();
    let tokens_after = estimate_compaction_tokens(None, chars_after, effective_budget);

    CompactionOutcome {
        compacted: true,
        tokens_before,
        tokens_after,
        dropped_messages: history_cutoff,
        kept_messages: history.len().saturating_sub(1),
        preserved_anchors: anchor_lines.len(),
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        summary_preview,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zain_harness_api::HistoryTool;

    #[test]
    fn compacts_128k_tokens_preserving_non_evictable_anchors_and_stays_bounded_on_repeats() {
        let padding = "x".repeat(3_100);
        let mut history = Vec::with_capacity(170);
        history.push(HistoryMessage {
            response_stats: None,
            role: "assistant".to_string(),
            content: "[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9\n[PLAN_INVARIANT] keep-deskgate".to_string(),
            tool: None,
        });
        for i in 1..170 {
            history.push(HistoryMessage {
                response_stats: None,
                role: if i % 2 == 0 { "assistant" } else { "user" }.to_string(),
                content: format!("turn-{i} referencing src/file_{i}.rs {padding}"),
                tool: None,
            });
        }

        let outcome = compact_history(&mut history, None, Some(6));
        assert!(outcome.compacted);
        assert!(outcome.tokens_before >= 120_000);
        assert!(outcome.tokens_after < outcome.tokens_before / 2);
        assert_eq!(outcome.preserved_anchors, 2);
        assert!(
            history[0]
                .content
                .contains("[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9")
        );
        assert!(history[0].content.contains("[PLAN_INVARIANT] keep-deskgate"));

        // Repeated compactions must not recursively nest summary headers or anchors.
        for round in 0..3 {
            history.push(HistoryMessage {
                response_stats: None,
                role: "assistant".to_string(),
                content: format!("[CORE_EFFECT] dispatch_id=disp-round-{round} fencing_epoch={round}"),
                tool: None,
            });
            for j in 0..12 {
                history.push(HistoryMessage {
                    response_stats: None,
                    role: "tool".to_string(),
                    content: format!("tool-output-r{round}-{j}"),
                    tool: Some(HistoryTool {
                        id: format!("call-r{round}-{j}"),
                        name: "search_text".to_string(),
                        input: serde_json::json!({ "pattern": "verify" }),
                    }),
                });
            }
            let repeat = compact_history(&mut history, None, Some(4));
            assert!(repeat.compacted, "round {round} compaction must not deadlock on kept tool rows");
            assert_eq!(
                history[0].content.matches(SUMMARY_HEADER_PREFIX).count(),
                1,
                "summary header nested in round {round}"
            );
            assert!(history[0].content.len() < 8_000);
        }
        assert!(
            history[0]
                .content
                .contains("[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9")
        );
        assert!(history[0].content.contains("[PLAN_INVARIANT] keep-deskgate"));

        if cfg!(not(debug_assertions)) {
            assert!(
                outcome.duration_ms < 25.0,
                "release 128k compaction took {} ms (>= 25 ms)",
                outcome.duration_ms
            );
        }
    }

    #[test]
    fn preserves_core_effect_anchors_in_non_leading_messages_with_summary_heading() {
        let mut history = Vec::new();
        history.push(HistoryMessage {
            response_stats: None,
            role: "user".to_string(),
            content: "initial ask".to_string(),
            tool: None,
        });
        history.push(HistoryMessage {
            response_stats: None,
            role: "assistant".to_string(),
            content: format!(
                "{SUMMARY_HEADER_PREFIX}\nDocument notes:\n[CORE_EFFECT] dispatch_id=disp-non-lead fencing_epoch=5"
            ),
            tool: None,
        });
        for i in 0..8 {
            history.push(HistoryMessage {
                response_stats: None,
                role: if i % 2 == 0 { "user" } else { "assistant" }.to_string(),
                content: format!("turn-{i} {}", "padding ".repeat(80)),
                tool: None,
            });
        }
        let outcome = compact_history(&mut history, None, Some(2));
        assert!(outcome.compacted);
        assert!(
            history[0]
                .content
                .contains("[CORE_EFFECT] dispatch_id=disp-non-lead fencing_epoch=5")
        );
    }
}
