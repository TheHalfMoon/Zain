// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

export type ProcessPromptState = "waiting_for_input" | "running" | "exited";

// Strip CSI, OSC, and 2-byte ESC sequences without touching printable text.
const ANSI_CURSOR_MOVE_RE = /\x1B\[\d*(?:;\d*)?[HfE]/gu;
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/gu;

const PROMPT_SUFFIX_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:>>>|\.\.\.)\s*$/u,
  /^(?:In \[\d+\]:|\.\.\.:)\s*$/u,
  /^(?:node>|>\s*|irb(?:\([^)]*\))?:\d+:\d+[>*]\s*)$/u,
  /^(?:postgres|mysql|sqlite|[a-zA-Z0-9_-]+)[=#-]>\s*$/u,
  /^(?:PS [^\r\n>]+>|C:\\[^\r\n>]*>)\s*$/u,
  /^(?:[^\r\n]*[$#%])\s*$/u,
  /\?\s*(?:\([^)]*\)|\[[^\]]*\])?:?\s*$/u,
];

export function stripAnsiEscapes(text: string): string {
  return text
    .replace(ANSI_CURSOR_MOVE_RE, "\n")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n");
}

export function detectProcessState(input: {
  readonly tailText: string;
  readonly exited: boolean;
}): ProcessPromptState {
  if (input.exited) return "exited";
  const cleaned = stripAnsiEscapes(input.tailText);
  if (cleaned.length === 0) return "running";
  const lines = cleaned.split("\n");
  let candidate = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length > 0) {
      candidate = trimmed;
      break;
    }
  }
  if (candidate.length === 0) return "running";
  for (const pattern of PROMPT_SUFFIX_PATTERNS) {
    if (pattern.test(candidate)) {
      return "waiting_for_input";
    }
  }
  return "running";
}

const SECRET_ASSIGNMENT_RE =
  /\b((?:[A-Za-z_][A-Za-z0-9_]*)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*)\s*=\s*([^\s'"]+|'[^']*'|"[^"]*")/giu;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const KNOWN_KEY_PREFIX_RE =
  /\b(?:(?:sk|pk|ghp|gho|glpat|xox[baprse])-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu)_[A-Za-z0-9]{12,}|(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{6,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|pypi[-_][A-Za-z0-9_-]{16,})\b/gu;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu;
const CREDENTIALED_URL_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gu;

/** Redacts likely secrets before recording `terminal.input` / `process.spawn` proposal metadata (H-03). */
export function redactTerminalInputForProposal(rawInput: string): string {
  const withoutTrailingCrLf = rawInput.replace(/[\r\n]+$/u, "");
  return withoutTrailingCrLf
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(CREDENTIALED_URL_RE, "$1$2:[REDACTED]@")
    .replace(SECRET_ASSIGNMENT_RE, "$1=[REDACTED]")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(KNOWN_KEY_PREFIX_RE, "[REDACTED_TOKEN]")
    .replace(JWT_RE, "[REDACTED_JWT]");
}
