use serde::{Deserialize, Serialize};

/// Hard ceiling for tool outputs kept in history or broadcast over NDJSON frames (`128 KiB`).
pub const DEFAULT_MAX_TOOL_OUTPUT_BYTES: usize = 128 * 1024;
/// Maximum line budget preserved before head+tail compaction triggers.
pub const DEFAULT_MAX_TOOL_OUTPUT_LINES: usize = 2000;
/// Cap on auxiliary error detail strings attached to `ToolDone`.
pub const DEFAULT_MAX_TOOL_ERROR_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TruncationOutcome {
    pub text: String,
    pub truncated: bool,
    pub original_bytes: usize,
    pub original_lines: usize,
    pub omitted_bytes: usize,
    pub omitted_lines: usize,
}

fn floor_char_boundary(s: &str, max_idx: usize) -> usize {
    let mut idx = max_idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, min_idx: usize) -> usize {
    let mut idx = min_idx.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

/// Bound large tool outputs to at most `DEFAULT_MAX_TOOL_OUTPUT_BYTES` (`128 KiB`) and
/// `DEFAULT_MAX_TOOL_OUTPUT_LINES` lines while preserving useful head and tail context.
pub fn truncate_tool_output(raw: &str) -> TruncationOutcome {
    truncate_tool_output_with_limits(
        raw,
        DEFAULT_MAX_TOOL_OUTPUT_BYTES,
        DEFAULT_MAX_TOOL_OUTPUT_LINES,
    )
}

/// Bound an optional tool error string safely well below frame limits.
pub fn truncate_tool_error(error: Option<String>) -> Option<String> {
    error.map(|err| truncate_tool_output_with_limits(&err, DEFAULT_MAX_TOOL_ERROR_BYTES, 250).text)
}

pub fn truncate_tool_output_with_limits(
    raw: &str,
    max_bytes: usize,
    max_lines: usize,
) -> TruncationOutcome {
    let original_bytes = raw.len();
    let original_lines = if raw.is_empty() {
        0
    } else {
        raw.lines().count()
    };

    if original_bytes <= max_bytes && original_lines <= max_lines {
        return TruncationOutcome {
            text: raw.to_string(),
            truncated: false,
            original_bytes,
            original_lines,
            omitted_bytes: 0,
            omitted_lines: 0,
        };
    }

    if max_bytes < 96 {
        let end = floor_char_boundary(raw, max_bytes);
        let text = raw[..end].to_string();
        let kept_lines = if text.is_empty() { 0 } else { text.lines().count() };
        return TruncationOutcome {
            omitted_bytes: original_bytes.saturating_sub(text.len()),
            omitted_lines: original_lines.saturating_sub(kept_lines),
            text,
            truncated: true,
            original_bytes,
            original_lines,
        };
    }

    // Reserve conservative space for the truncation banner so total output never exceeds max_bytes.
    let probe_notice = format!(
        "\n... [output truncated: omitted {original_bytes} bytes, {original_lines} lines; limit {max_bytes} bytes] ...\n"
    );
    let content_budget = max_bytes.saturating_sub(probe_notice.len());
    let head_budget = (content_budget * 2) / 5;
    let tail_budget = content_budget.saturating_sub(head_budget);

    let mut head_end = floor_char_boundary(raw, head_budget);
    // Align head cleanly to a line boundary when one falls near the cutoff.
    if let Some(last_nl) = raw[..head_end].rfind('\n')
        && last_nl >= head_end / 2
    {
        head_end = last_nl + 1;
    }

    let min_tail_start = raw.len().saturating_sub(tail_budget).max(head_end);
    let mut tail_start = ceil_char_boundary(raw, min_tail_start);
    if let Some(rel_nl) = raw[tail_start..].find('\n')
        && tail_start + rel_nl + 1 < raw.len()
        && raw.len().saturating_sub(tail_start + rel_nl + 1) >= tail_budget / 2
    {
        tail_start = tail_start + rel_nl + 1;
    }

    let head = &raw[..head_end];
    let tail = &raw[tail_start..];
    let omitted_bytes = tail_start.saturating_sub(head_end);
    let middle = &raw[head_end..tail_start];
    let omitted_lines = middle.bytes().filter(|&b| b == b'\n').count();

    let notice = format!(
        "\n... [output truncated: omitted {omitted_bytes} bytes, ~{omitted_lines} lines; limit {max_bytes} bytes] ...\n"
    );
    let mut combined = String::with_capacity(head.len() + notice.len() + tail.len());
    combined.push_str(head);
    combined.push_str(&notice);
    combined.push_str(tail);

    if combined.len() > max_bytes {
        let clamp = floor_char_boundary(&combined, max_bytes);
        combined.truncate(clamp);
    }

    TruncationOutcome {
        text: combined,
        truncated: true,
        original_bytes,
        original_lines,
        omitted_bytes,
        omitted_lines,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_small_outputs_verbatim() {
        let out = truncate_tool_output("line 1\nline 2\n");
        assert!(!out.truncated);
        assert_eq!(out.text, "line 1\nline 2\n");
        assert_eq!(out.omitted_bytes, 0);
    }

    #[test]
    fn truncates_oversized_output_below_128_kib_preserving_head_tail_and_utf8() {
        let mut raw = String::from("HEAD_MARKER_αβγ\n");
        for i in 0..5000 {
            raw.push_str(&format!("payload line {i:04} — unicode café 🚀 padding padding padding\n"));
        }
        raw.push_str("TAIL_MARKER_ωψ\n");
        assert!(raw.len() > DEFAULT_MAX_TOOL_OUTPUT_BYTES);

        let out = truncate_tool_output(&raw);
        assert!(out.truncated);
        assert!(out.text.len() <= DEFAULT_MAX_TOOL_OUTPUT_BYTES);
        assert!(out.text.contains("HEAD_MARKER_αβγ"));
        assert!(out.text.contains("TAIL_MARKER_ωψ"));
        assert!(out.text.contains("output truncated:"));
        assert!(out.omitted_bytes > 0);
    }

    #[test]
    fn handles_line_overflow_within_byte_limit() {
        let raw = "x\n".repeat(DEFAULT_MAX_TOOL_OUTPUT_LINES + 500);
        let out = truncate_tool_output(&raw);
        assert!(out.truncated);
        assert!(out.text.contains("output truncated:"));
        assert!(out.text.len() <= DEFAULT_MAX_TOOL_OUTPUT_BYTES);
    }
}
