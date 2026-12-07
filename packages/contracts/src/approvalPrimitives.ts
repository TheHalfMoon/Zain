import * as Schema from "effect/Schema";

export const ApprovalLevel = Schema.Literals(["A1", "A2", "A3"]);
export type ApprovalLevel = typeof ApprovalLevel.Type;

export const ApprovalDisplayLevel = Schema.Literals(["A1", "A2", "A3", "UNENROLLED"]);
export type ApprovalDisplayLevel = typeof ApprovalDisplayLevel.Type;

/** Exact §17.4.5 human-facing claim templates rendered for each verified approval level. */
export const APPROVAL_CLAIM_TEMPLATES = {
  A1: "Approved with your device authenticator in a window drawn by Zain Core; the text you saw is bound to the approval.",
  A2: "Approved with your device authenticator in an isolated Zain window; the desktop process is trusted for what you saw.",
  A3: "Approved with a one-time code. No device-bound user presence; codes can be phished.",
  UNENROLLED:
    "Unenrolled fallback mode (Server-trusted development compatibility only; enroll WebAuthn for hardware-bound approvals).",
} as const satisfies Record<ApprovalDisplayLevel, string>;

/** Exact §17.4.5 per-level boundaries excluded from approval claims. */
export const APPROVAL_NOT_CLAIMED_TEMPLATES = {
  A1: "protection from a compromised Zain Server (which launches Core) or same-user malware",
  A2: "protection from a compromised desktop main, Server or same-user malware",
  A3: "user presence, device binding, display integrity beyond A2",
  UNENROLLED:
    "hardware-bound user presence, display integrity, or tamper-resistant approval binding",
} as const satisfies Record<ApprovalDisplayLevel, string>;

export const CoreOperatingMode = Schema.Literals(["ENFORCE", "OBSERVE"]);
export type CoreOperatingMode = typeof CoreOperatingMode.Type;

export const LedgerAnchorStatus = Schema.Literals([
  "UNANCHORED",
  "ANCHORED_COMPLETE",
  "ANCHORED_PARTIAL",
  "DIVERGED_PREFIX_REWRITTEN",
  "DIVERGED_TRUNCATED_BELOW_ANCHOR",
  "ANCHOR_SIGNATURE_INVALID",
]);
export type LedgerAnchorStatus = typeof LedgerAnchorStatus.Type;

export const LedgerVerifyReportSchema = Schema.Struct({
  valid: Schema.Boolean,
  eventCount: Schema.Number,
  headSeq: Schema.Number,
  headHash: Schema.String,
  anchorStatus: LedgerAnchorStatus,
  anchoredThroughSeq: Schema.Number,
  anchoredHeadHash: Schema.optionalKey(Schema.String),
  anchoredAtMs: Schema.optionalKey(Schema.Number),
  anchoredTag: Schema.optionalKey(Schema.String),
  unanchoredStartSeq: Schema.optionalKey(Schema.Number),
  unanchoredEndSeq: Schema.optionalKey(Schema.Number),
  unanchoredEventCount: Schema.Number,
  unanchoredChainTamperDetectable: Schema.Boolean,
  integrityNotice: Schema.String,
  invalidAnchorTags: Schema.Array(Schema.String),
});
export type LedgerVerifyReport = typeof LedgerVerifyReportSchema.Type;
