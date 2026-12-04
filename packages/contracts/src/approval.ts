import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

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

export const CoreOperatingMode = Schema.Literals(["ENFORCE", "OBSERVE"]);
export type CoreOperatingMode = typeof CoreOperatingMode.Type;

export const ApprovalOpKind = Schema.Literals([
  "approve",
  "enroll",
  "credential_add",
  "credential_replace",
  "credential_remove",
  "set_level",
  "recover",
  "core_mode_set",
]);
export type ApprovalOpKind = typeof ApprovalOpKind.Type;

export const ApprovalSubmitOp = Schema.Literals([
  "resolve",
  "enroll",
  "credential_add",
  "credential_replace",
  "credential_remove",
  "set_level",
  "recover",
]);
export type ApprovalSubmitOp = typeof ApprovalSubmitOp.Type;

export const ApprovalCredentialKind = Schema.Literals(["webauthn", "totp"]);
export type ApprovalCredentialKind = typeof ApprovalCredentialKind.Type;

export const ApprovalResolutionDecision = Schema.Literals(["ALLOW", "DENY"]);
export type ApprovalResolutionDecision = typeof ApprovalResolutionDecision.Type;

export const ApprovalScopeSchema = Schema.Literals(["once", "session", "persistent"]);
export type ApprovalScope = typeof ApprovalScopeSchema.Type;

export const WebAuthnAssertionSchema = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  clientDataJsonB64: TrimmedNonEmptyString,
  authenticatorDataB64: TrimmedNonEmptyString,
  signatureB64: Schema.String,
  attestationObjectB64: Schema.optionalKey(Schema.String),
  publicKeyCoseB64: Schema.optionalKey(Schema.String),
});
export type WebAuthnAssertionInput = typeof WebAuthnAssertionSchema.Type;

export const CoreApprovalSubmissionSchema = Schema.Struct({
  challengeId: TrimmedNonEmptyString,
  assertion: Schema.optionalKey(WebAuthnAssertionSchema),
  totpCode: Schema.optionalKey(Schema.String),
});
export type CoreApprovalSubmission = typeof CoreApprovalSubmissionSchema.Type;

export const ApprovalCredentialSummarySchema = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  kind: ApprovalCredentialKind,
  level: ApprovalLevel,
  rpId: Schema.String,
  label: Schema.String,
  signCount: Schema.Number,
  createdSeq: Schema.Number,
});
export type ApprovalCredentialSummary = typeof ApprovalCredentialSummarySchema.Type;

export const CoreApprovalStatusSchema = Schema.Struct({
  op: Schema.String,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  claimTemplate: Schema.String,
  credentials: Schema.Array(ApprovalCredentialSummarySchema),
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  recoveryBannerUntilMs: Schema.optionalKey(Schema.Number),
  fencingEpoch: Schema.optionalKey(Schema.Number),
  ledgerSeq: Schema.optionalKey(Schema.Number),
  ledgerHash: Schema.optionalKey(Schema.String),
});
export type CoreApprovalStatus = typeof CoreApprovalStatusSchema.Type;

export const CoreApprovalChallengeBundleSchema = Schema.Struct({
  op: Schema.String,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  claimTemplate: Schema.String,
  challengeId: TrimmedNonEmptyString,
  challengeBase64url: TrimmedNonEmptyString,
  rpId: Schema.String,
  displayText: Schema.String,
  displayTextDigest: TrimmedNonEmptyString,
  expiresAtMs: Schema.Number,
  fencingEpoch: Schema.Number,
  approvalLevel: Schema.optionalKey(ApprovalLevel),
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  recoveryBannerUntilMs: Schema.optionalKey(Schema.Number),
});
export type CoreApprovalChallengeBundle = typeof CoreApprovalChallengeBundleSchema.Type;

export const CoreApprovalPrepareRequestSchema = Schema.Struct({
  opKind: ApprovalOpKind,
  projectId: Schema.optionalKey(Schema.String),
  proposalId: Schema.optionalKey(Schema.String),
  logicalOperationId: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(ApprovalResolutionDecision),
  scope: Schema.optionalKey(ApprovalScopeSchema),
  ttlMs: Schema.optionalKey(Schema.Number),
  grantTtlMs: Schema.optionalKey(Schema.Number),
  targetLevel: Schema.optionalKey(ApprovalLevel),
  credentialKind: Schema.optionalKey(ApprovalCredentialKind),
  credentialId: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  expectedRpId: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(CoreOperatingMode),
});
export type CoreApprovalPrepareRequest = typeof CoreApprovalPrepareRequestSchema.Type;

export const CoreApprovalSubmitRequestSchema = Schema.Struct({
  op: ApprovalSubmitOp,
  projectId: Schema.optionalKey(Schema.String),
  proposalId: Schema.optionalKey(Schema.String),
  logicalOperationId: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(ApprovalResolutionDecision),
  scope: Schema.optionalKey(ApprovalScopeSchema),
  ttlMs: Schema.optionalKey(Schema.Number),
  grantTtlMs: Schema.optionalKey(Schema.Number),
  targetLevel: Schema.optionalKey(ApprovalLevel),
  credentialKind: Schema.optionalKey(ApprovalCredentialKind),
  credentialId: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  challengeId: Schema.optionalKey(Schema.String),
  assertion: Schema.optionalKey(WebAuthnAssertionSchema),
  newCredential: Schema.optionalKey(WebAuthnAssertionSchema),
  totpCode: Schema.optionalKey(Schema.String),
  recoveryCode: Schema.optionalKey(Schema.String),
  expectedRpId: Schema.optionalKey(Schema.String),
});
export type CoreApprovalSubmitInput = typeof CoreApprovalSubmitRequestSchema.Type;

export const CoreApprovalSubmitResultSchema = Schema.Struct({
  op: Schema.String,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  claimTemplate: Schema.String,
  credentials: Schema.Array(ApprovalCredentialSummarySchema),
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  recoveryBannerUntilMs: Schema.optionalKey(Schema.Number),
  approvalLevel: Schema.optionalKey(ApprovalDisplayLevel),
  verifiedLevel: Schema.optionalKey(ApprovalDisplayLevel),
  decision: Schema.optionalKey(Schema.String),
  grantId: Schema.optionalKey(Schema.String),
  scopedGrantId: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  credentialId: Schema.optionalKey(Schema.String),
  recoveryCode: Schema.optionalKey(Schema.String),
  totpSecretBase32: Schema.optionalKey(Schema.String),
  otpauthUri: Schema.optionalKey(Schema.String),
  newFencingEpoch: Schema.optionalKey(Schema.Number),
  ledgerSeq: Schema.optionalKey(Schema.Number),
  ledgerHash: Schema.optionalKey(Schema.String),
});
export type CoreApprovalSubmitResult = typeof CoreApprovalSubmitResultSchema.Type;

export const CoreModeStatusSchema = Schema.Struct({
  mode: CoreOperatingMode,
  observeCompiledIn: Schema.Boolean,
  bannerRequired: Schema.Boolean,
  ledgerSeq: Schema.optionalKey(Schema.Number),
  ledgerHash: Schema.optionalKey(Schema.String),
});
export type CoreModeStatus = typeof CoreModeStatusSchema.Type;

export const CoreModeSetRequestSchema = Schema.Struct({
  mode: CoreOperatingMode,
  challengeId: Schema.optionalKey(Schema.String),
  assertion: Schema.optionalKey(WebAuthnAssertionSchema),
});
export type CoreModeSetRequest = typeof CoreModeSetRequestSchema.Type;

export const DesktopApprovalCeremonyRequestSchema = Schema.Struct({
  opKind: ApprovalOpKind,
  projectId: Schema.optionalKey(Schema.String),
  proposalId: Schema.optionalKey(Schema.String),
  logicalOperationId: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(ApprovalResolutionDecision),
  scope: Schema.optionalKey(ApprovalScopeSchema),
  ttlMs: Schema.optionalKey(Schema.Number),
  grantTtlMs: Schema.optionalKey(Schema.Number),
  targetLevel: Schema.optionalKey(ApprovalLevel),
  credentialKind: Schema.optionalKey(ApprovalCredentialKind),
  credentialId: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(CoreOperatingMode),
});
export type DesktopApprovalCeremonyRequest = typeof DesktopApprovalCeremonyRequestSchema.Type;

export const DesktopApprovalCeremonyResultSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  status: Schema.optionalKey(CoreApprovalSubmitResultSchema),
  coreMode: Schema.optionalKey(CoreModeStatusSchema),
  error: Schema.optionalKey(Schema.String),
});
export type DesktopApprovalCeremonyResult = typeof DesktopApprovalCeremonyResultSchema.Type;

export const LedgerAnchorStatus = Schema.Literals([
  "UNANCHORED",
  "ANCHORED_COMPLETE",
  "ANCHORED_PARTIAL",
  "DIVERGED_PREFIX_REWRITTEN",
  "DIVERGED_TRUNCATED_BELOW_ANCHOR",
  "ANCHOR_SIGNATURE_INVALID",
]);
export type LedgerAnchorStatus = typeof LedgerAnchorStatus.Type;

export const LedgerVerifyRequestSchema = Schema.Struct({
  repoPath: Schema.optionalKey(Schema.String),
  allowedSignersPath: Schema.optionalKey(Schema.String),
});
export type LedgerVerifyRequest = typeof LedgerVerifyRequestSchema.Type;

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

export const LedgerAnchorRequestSchema = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  signingKeyPath: TrimmedNonEmptyString,
  signerIdentity: TrimmedNonEmptyString,
  allowedSignersPath: Schema.optionalKey(Schema.String),
  attachGitNote: Schema.optionalKey(Schema.Boolean),
});
export type LedgerAnchorRequest = typeof LedgerAnchorRequestSchema.Type;

export const LedgerAnchorResultSchema = Schema.Struct({
  tagName: Schema.String,
  noteRef: Schema.optionalKey(Schema.String),
  headSeq: Schema.Number,
  headHash: Schema.String,
  anchoredAtMs: Schema.Number,
  signerIdentity: Schema.String,
});
export type LedgerAnchorResult = typeof LedgerAnchorResultSchema.Type;

export const CoreTrustIndicatorSchema = Schema.Struct({
  coreMode: CoreOperatingMode,
  observeCompiledIn: Schema.Boolean,
  bannerRequired: Schema.Boolean,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  claimTemplate: Schema.String,
  mediationSummary: Schema.String,
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  recoveryBannerUntilMs: Schema.optionalKey(Schema.Number),
  ledgerIntegrity: LedgerVerifyReportSchema,
});
export type CoreTrustIndicator = typeof CoreTrustIndicatorSchema.Type;

export const CoreInboxPendingApprovalSchema = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  logicalOperationId: Schema.String,
  projectId: Schema.String,
  missionId: Schema.String,
  effectClass: Schema.String,
  exactTarget: Schema.String,
  principalId: Schema.String,
  replayClass: Schema.String,
  fencingEpoch: Schema.Number,
  expiresAtMs: Schema.optionalKey(Schema.Number),
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
});
export type CoreInboxPendingApproval = typeof CoreInboxPendingApprovalSchema.Type;

export const CoreInboxUnknownOutcomeSchema = Schema.Struct({
  dispatchId: TrimmedNonEmptyString,
  grantId: Schema.String,
  logicalOperationId: Schema.String,
  projectId: Schema.String,
  missionId: Schema.String,
  effectClass: Schema.String,
  exactTarget: Schema.String,
  executionIdentity: Schema.String,
  replayClass: Schema.String,
  fencingEpoch: Schema.Number,
  outcomeState: Schema.Literals(["OPEN_DISPATCH", "UNKNOWN"]),
  contentObservation: Schema.optionalKey(Schema.String),
  retrySafety: Schema.optionalKey(Schema.String),
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
});
export type CoreInboxUnknownOutcome = typeof CoreInboxUnknownOutcomeSchema.Type;

export const CoreInboxExpiredItemSchema = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  itemKind: Schema.Literals(["proposal", "challenge"]),
  projectId: Schema.String,
  effectClass: Schema.String,
  exactTarget: Schema.String,
  expiredAtMs: Schema.Number,
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
});
export type CoreInboxExpiredItem = typeof CoreInboxExpiredItemSchema.Type;

export const CoreInboxOutcomeRecordSchema = Schema.Struct({
  recordId: TrimmedNonEmptyString,
  recordKind: Schema.Literals(["dispatch", "grant"]),
  projectId: Schema.String,
  missionId: Schema.String,
  effectClass: Schema.String,
  exactTarget: Schema.String,
  status: Schema.String,
  replayClass: Schema.String,
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
});
export type CoreInboxOutcomeRecord = typeof CoreInboxOutcomeRecordSchema.Type;

export const CoreInboxSnapshotRequestSchema = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  repoPath: Schema.optionalKey(Schema.String),
  allowedSignersPath: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
});
export type CoreInboxSnapshotRequest = typeof CoreInboxSnapshotRequestSchema.Type;

export const CoreInboxSnapshotSchema = Schema.Struct({
  generatedAtMs: Schema.Number,
  trustIndicator: CoreTrustIndicatorSchema,
  pendingApprovals: Schema.Array(CoreInboxPendingApprovalSchema),
  unknownOutcomes: Schema.Array(CoreInboxUnknownOutcomeSchema),
  expiredItems: Schema.Array(CoreInboxExpiredItemSchema),
  recentOutcomes: Schema.Array(CoreInboxOutcomeRecordSchema),
});
export type CoreInboxSnapshot = typeof CoreInboxSnapshotSchema.Type;

export const CoreGrantSummarySchema = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  logicalOperationId: Schema.String,
  projectId: Schema.String,
  effectClass: Schema.String,
  exactTarget: Schema.String,
  principalId: Schema.String,
  missionId: Schema.String,
  scope: Schema.String,
  approvalLevel: Schema.optionalKey(ApprovalLevel),
  fencingEpoch: Schema.Number,
  expiresAtMs: Schema.optionalKey(Schema.Number),
  dispatchedCount: Schema.Number,
  consumedChildCount: Schema.Number,
  revoked: Schema.Boolean,
  createdSeq: Schema.Number,
});
export type CoreGrantSummary = typeof CoreGrantSummarySchema.Type;

export const CoreGrantListRequestSchema = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(ApprovalScopeSchema),
  includeRevoked: Schema.optionalKey(Schema.Boolean),
});
export type CoreGrantListRequest = typeof CoreGrantListRequestSchema.Type;

export const CoreGrantListResponseSchema = Schema.Struct({
  grants: Schema.Array(CoreGrantSummarySchema),
  fencingEpoch: Schema.Number,
});
export type CoreGrantListResponse = typeof CoreGrantListResponseSchema.Type;

export const CoreGrantRevokeRequestSchema = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  grantId: Schema.optionalKey(Schema.String),
  principalId: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});
export type CoreGrantRevokeRequest = typeof CoreGrantRevokeRequestSchema.Type;

export const CoreGrantRevokeResultSchema = Schema.Struct({
  revokedGrants: Schema.Array(CoreGrantSummarySchema),
  restartedSessionIds: Schema.Array(Schema.String),
  ledgerSeq: Schema.optionalKey(Schema.Number),
  ledgerHash: Schema.optionalKey(Schema.String),
  fencingEpoch: Schema.Number,
});
export type CoreGrantRevokeResult = typeof CoreGrantRevokeResultSchema.Type;
