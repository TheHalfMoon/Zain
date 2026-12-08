/**
 * Streaming, zero-ReDoS parser for terminal OSC 7501 agent status sequences
 * (`ESC ] 7501 ; <key=value;...> (BEL | ESC \)`).
 */

export type TerminalAgentStatusState = "idle" | "working" | "waiting_approval" | "error" | "done";

export interface TerminalAgentStatus {
  readonly state: TerminalAgentStatusState;
  readonly agent?: string | undefined;
  readonly label?: string | undefined;
  readonly task?: string | undefined;
}

export interface ParseOsc7501Result {
  readonly statuses: ReadonlyArray<TerminalAgentStatus>;
  readonly carry: string;
}

const OSC_7501_PREFIX = "\u001b]7501;";
const MAX_OSC_PAYLOAD_CHARS = 1_024;
const MAX_CARRY_CHARS = 2_048;

function sanitizeField(raw: string, maxLen: number): string {
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      continue;
    }
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trim();
}

function normalizeState(raw: string): TerminalAgentStatusState | null {
  const clean = sanitizeField(raw, 40).toLowerCase();
  if (clean === "idle" || clean === "ready") return "idle";
  if (clean === "working" || clean === "running" || clean === "busy") return "working";
  if (clean === "waiting_approval" || clean === "approval" || clean === "blocked") {
    return "waiting_approval";
  }
  if (clean === "error" || clean === "failed") return "error";
  if (clean === "done" || clean === "completed" || clean === "complete") return "done";
  return null;
}

function parsePayload(rawPayload: string): TerminalAgentStatus | null {
  if (rawPayload.length === 0 || rawPayload.length > MAX_OSC_PAYLOAD_CHARS) {
    return null;
  }
  const parts = rawPayload.split(";");
  let parsedState: TerminalAgentStatusState | null = null;
  let agent: string | undefined;
  let label: string | undefined;
  let task: string | undefined;

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part.length === 0) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      const bareState = normalizeState(part);
      if (bareState !== null && parsedState === null) {
        parsedState = bareState;
      }
      continue;
    }
    const key = sanitizeField(part.slice(0, eqIdx), 32).toLowerCase();
    const val = sanitizeField(part.slice(eqIdx + 1), 120);
    if (val.length === 0) continue;
    if (key === "state" || key === "status") {
      parsedState = normalizeState(val);
    } else if (key === "agent" || key === "tool") {
      agent = val;
    } else if (key === "label" || key === "title") {
      label = val;
    } else if (key === "task" || key === "summary") {
      task = val;
    }
  }

  if (parsedState === null) {
    return null;
  }
  return {
    state: parsedState,
    ...(agent !== undefined ? { agent } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(task !== undefined ? { task } : {}),
  };
}

function findSequenceEnd(
  input: string,
  fromIndex: number,
):
  | { kind: "terminated"; endIndex: number; skipLen: number }
  | { kind: "aborted"; resumeAt: number }
  | null {
  for (let i = fromIndex; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch === 0x07) {
      return { kind: "terminated", endIndex: i, skipLen: 1 };
    }
    if (ch === 0x1b) {
      if (i + 1 >= input.length) {
        return null;
      }
      if (input.charCodeAt(i + 1) === 0x5c) {
        return { kind: "terminated", endIndex: i, skipLen: 2 };
      }
      // Unescaped ESC inside payload aborts this sequence so a following escape is parsed cleanly.
      return { kind: "aborted", resumeAt: i };
    }
  }
  return null;
}

function capUtf16CodePointSafe(raw: string, maxUnits: number): string {
  let out = "";
  for (const ch of raw) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

export function formatOsc7501WireLabel(status: TerminalAgentStatus): string | null {
  if (status.state === "idle" || status.state === "done") {
    return null;
  }
  if (status.label && status.label.trim().length > 0) {
    return capUtf16CodePointSafe(status.label.trim(), 128);
  }
  const actor = status.agent && status.agent.trim().length > 0 ? status.agent.trim() : "agent";
  const detail = status.task && status.task.trim().length > 0 ? ` (${status.task.trim()})` : "";
  return capUtf16CodePointSafe(`${actor}: ${status.state}${detail}`, 128);
}

function trailingPartialPrefix(input: string): string {
  const lastEsc = input.lastIndexOf("\u001b");
  if (lastEsc === -1) return "";
  const tail = input.slice(lastEsc);
  if (OSC_7501_PREFIX.startsWith(tail)) {
    return tail;
  }
  if (tail.startsWith(OSC_7501_PREFIX)) {
    return tail.length <= MAX_CARRY_CHARS ? tail : "";
  }
  return "";
}

export function parseOsc7501Chunk(carry: string, chunk: string): ParseOsc7501Result {
  const combined = carry.length > MAX_CARRY_CHARS ? chunk : `${carry}${chunk}`;
  const statuses: TerminalAgentStatus[] = [];
  let cursor = 0;

  while (cursor < combined.length) {
    const startIdx = combined.indexOf(OSC_7501_PREFIX, cursor);
    if (startIdx === -1) {
      return {
        statuses,
        carry: trailingPartialPrefix(combined.slice(cursor)),
      };
    }
    const payloadStart = startIdx + OSC_7501_PREFIX.length;
    const term = findSequenceEnd(combined, payloadStart);
    if (term === null) {
      const rem = combined.slice(startIdx);
      return {
        statuses,
        carry: rem.length <= MAX_CARRY_CHARS ? rem : "",
      };
    }
    if (term.kind === "aborted") {
      cursor = term.resumeAt;
      continue;
    }
    const payload = combined.slice(payloadStart, term.endIndex);
    const parsed = parsePayload(payload);
    if (parsed !== null) {
      statuses.push(parsed);
    }
    cursor = term.endIndex + term.skipLen;
  }

  return { statuses, carry: "" };
}
