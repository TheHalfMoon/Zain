import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CodeReviewMode = Schema.Literals(["delegated", "engine"]);
export type CodeReviewMode = typeof CodeReviewMode.Type;

export const CodeReviewRunStatus = Schema.Literals([
  "queued",
  "running",
  "complete",
  "partial",
  "failed",
  "cancelled",
  "skipped",
]);
export type CodeReviewRunStatus = typeof CodeReviewRunStatus.Type;

export const CodeReviewSeverity = Schema.Literals(["critical", "high", "medium", "low"]);
export type CodeReviewSeverity = typeof CodeReviewSeverity.Type;

export const CodeReviewCategory = Schema.Literals([
  "bug",
  "security",
  "performance",
  "maintainability",
  "test",
  "style",
  "documentation",
  "other",
]);
export type CodeReviewCategory = typeof CodeReviewCategory.Type;

export const CodeReviewRuleSource = Schema.Literals([
  "custom",
  "project",
  "global",
  "system",
  "continue-import",
]);
export type CodeReviewRuleSource = typeof CodeReviewRuleSource.Type;

export const CodeReviewDispositionState = Schema.Literals([
  "OPEN",
  "ACCEPTED",
  "DISMISSED",
  "PROPOSED_DISMISSED",
  "PROPOSED_ACCEPTED",
  "FIX_PROPOSED",
  "FIX_APPLIED",
  "VERIFIED",
  "STALE",
  "UNDONE",
]);
export type CodeReviewDispositionState = typeof CodeReviewDispositionState.Type;

export const CodeReviewDismissReason = Schema.Literals([
  "false_positive",
  "wont_fix",
  "duplicate",
  "out_of_scope",
]);
export type CodeReviewDismissReason = typeof CodeReviewDismissReason.Type;

export const ReviewSnapshotManifestEntry = Schema.Struct({
  path: TrimmedNonEmptyString,
  blobOid: TrimmedNonEmptyString,
  mode: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
  lineCount: NonNegativeInt,
  isSymlink: Schema.Boolean,
  sha256: TrimmedNonEmptyString,
  ruleGroupId: Schema.optionalKey(Schema.String),
});
export type ReviewSnapshotManifestEntry = typeof ReviewSnapshotManifestEntry.Type;

export const ReviewSnapshotGroup = Schema.Struct({
  groupId: TrimmedNonEmptyString,
  title: Schema.String,
  paths: Schema.Array(TrimmedNonEmptyString),
  ruleSource: CodeReviewRuleSource,
  rulePattern: Schema.String,
  ruleText: Schema.String,
});
export type ReviewSnapshotGroup = typeof ReviewSnapshotGroup.Type;

export const ReviewSnapshotSecretHit = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: Schema.Literals(["path_glob", "content_pattern"]),
  detail: Schema.String,
});
export type ReviewSnapshotSecretHit = typeof ReviewSnapshotSecretHit.Type;

export const ReviewSnapshotManifest = Schema.Struct({
  schema: Schema.Literal("zain.review-manifest/v1"),
  snapshotId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  baseOid: Schema.NullOr(TrimmedNonEmptyString),
  headOid: TrimmedNonEmptyString,
  entries: Schema.Array(ReviewSnapshotManifestEntry),
  groups: Schema.Array(ReviewSnapshotGroup),
  ruleConfigSha256: Schema.String,
  secretHits: Schema.Array(ReviewSnapshotSecretHit),
  totalBytes: NonNegativeInt,
  manifestSha256: TrimmedNonEmptyString,
});
export type ReviewSnapshotManifest = typeof ReviewSnapshotManifest.Type;

export const CodeReviewFindingAnchor = Schema.Struct({
  blobOid: TrimmedNonEmptyString,
  startLine: PositiveInt,
  endLine: PositiveInt,
  targetLines: Schema.Array(Schema.String),
  contextBefore: Schema.Array(Schema.String),
  contextAfter: Schema.Array(Schema.String),
});
export type CodeReviewFindingAnchor = typeof CodeReviewFindingAnchor.Type;

export const CodeReviewFindingInput = Schema.Struct({
  path: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  category: CodeReviewCategory,
  severity: CodeReviewSeverity,
  content: Schema.String,
  groupId: Schema.optionalKey(Schema.String),
  confidence: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  thinking: Schema.optionalKey(Schema.String),
  existingCode: Schema.optionalKey(Schema.String),
  suggestionCode: Schema.optionalKey(Schema.String),
  ruleSource: Schema.optionalKey(CodeReviewRuleSource),
  rulePattern: Schema.optionalKey(Schema.String),
});
export type CodeReviewFindingInput = typeof CodeReviewFindingInput.Type;

export const CodeReviewFinding = Schema.Struct({
  findingId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  startLine: PositiveInt,
  endLine: PositiveInt,
  category: CodeReviewCategory,
  severity: CodeReviewSeverity,
  confidence: Schema.NullOr(Schema.Number),
  content: Schema.String,
  existingCode: Schema.optionalKey(Schema.String),
  suggestionCode: Schema.optionalKey(Schema.String),
  anchor: CodeReviewFindingAnchor,
  rule: Schema.Struct({
    source: CodeReviewRuleSource,
    pattern: Schema.String,
  }),
  producer: Schema.Struct({
    mode: CodeReviewMode,
    routeId: Schema.String,
    modelId: Schema.String,
    groupId: Schema.String,
  }),
  state: CodeReviewDispositionState,
  previouslyDismissedId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type CodeReviewFinding = typeof CodeReviewFinding.Type;

export const CodeReviewNormalizationWarning = Schema.Struct({
  code: TrimmedNonEmptyString,
  path: Schema.String,
  detail: Schema.String,
});
export type CodeReviewNormalizationWarning = typeof CodeReviewNormalizationWarning.Type;

export const CodeReviewDispositionActor = Schema.Struct({
  kind: Schema.Literals(["user", "agent"]),
  routeId: Schema.optionalKey(Schema.String),
});
export type CodeReviewDispositionActor = typeof CodeReviewDispositionActor.Type;

export const CodeReviewDisposition = Schema.Struct({
  dispositionId: TrimmedNonEmptyString,
  findingId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  state: CodeReviewDispositionState,
  reason: Schema.optionalKey(CodeReviewDismissReason),
  note: Schema.optionalKey(Schema.String),
  actor: CodeReviewDispositionActor,
  createdAt: IsoDateTime,
});
export type CodeReviewDisposition = typeof CodeReviewDisposition.Type;

export const CodeReviewCoverage = Schema.Struct({
  selected: NonNegativeInt,
  completed: NonNegativeInt,
  failed: NonNegativeInt,
  waived: NonNegativeInt,
  completedGroupIds: Schema.Array(Schema.String),
  failedGroupIds: Schema.Array(Schema.String),
});
export type CodeReviewCoverage = typeof CodeReviewCoverage.Type;

export const CodeReviewRunRecord = Schema.Struct({
  runId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  mode: CodeReviewMode,
  status: CodeReviewRunStatus,
  baseOid: Schema.NullOr(TrimmedNonEmptyString),
  headOid: TrimmedNonEmptyString,
  routeId: Schema.String,
  providerFamily: Schema.String,
  modelId: Schema.String,
  isLocalRoute: Schema.Boolean,
  manifest: ReviewSnapshotManifest,
  coverage: CodeReviewCoverage,
  warnings: Schema.Array(CodeReviewNormalizationWarning),
  coreGrantId: Schema.NullOr(Schema.String),
  coreDispatchId: Schema.NullOr(Schema.String),
  findingsDigest: TrimmedNonEmptyString,
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type CodeReviewRunRecord = typeof CodeReviewRunRecord.Type;

export const CodeReviewBuilderCandidate = Schema.Struct({
  routeId: Schema.String,
  providerFamily: Schema.String,
  modelId: Schema.String,
  endpointUrl: Schema.optionalKey(Schema.String),
  accountRef: Schema.optionalKey(Schema.String),
});
export type CodeReviewBuilderCandidate = typeof CodeReviewBuilderCandidate.Type;

export const CodeReviewStartInput = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  headRef: Schema.optionalKey(TrimmedNonEmptyString),
  baseRef: Schema.optionalKey(TrimmedNonEmptyString),
  mode: Schema.optionalKey(CodeReviewMode),
  confidential: Schema.optionalKey(Schema.Boolean),
  driverKind: Schema.String,
  providerInstanceId: Schema.optionalKey(Schema.String),
  routeId: Schema.optionalKey(Schema.String),
  modelId: Schema.String,
  endpointUrl: Schema.optionalKey(Schema.String),
  accountRef: Schema.optionalKey(Schema.String),
  useLoopbackProxy: Schema.optionalKey(Schema.Boolean),
  cloudEgressApproved: Schema.optionalKey(Schema.Boolean),
  secretScreenApproved: Schema.optionalKey(Schema.Boolean),
  authorizationGrantId: Schema.optionalKey(Schema.String),
  maxDisclosureBytes: Schema.optionalKey(PositiveInt),
  builderCandidate: Schema.optionalKey(CodeReviewBuilderCandidate),
});
export type CodeReviewStartInput = typeof CodeReviewStartInput.Type;

export const CodeReviewRequestAuditSummary = Schema.Struct({
  requestIndex: NonNegativeInt,
  upstreamOrigin: Schema.String,
  requestBodySha256: Schema.String,
  requestBytes: NonNegativeInt,
  statusCode: NonNegativeInt,
});
export type CodeReviewRequestAuditSummary = typeof CodeReviewRequestAuditSummary.Type;

export const CodeReviewStartResult = Schema.Struct({
  run: CodeReviewRunRecord,
  findings: Schema.Array(CodeReviewFinding),
  requestLogCount: NonNegativeInt,
  requestBodyAudit: Schema.optionalKey(Schema.Array(CodeReviewRequestAuditSummary)),
});
export type CodeReviewStartResult = typeof CodeReviewStartResult.Type;

export const CodeReviewGetResult = Schema.Struct({
  run: CodeReviewRunRecord,
  findings: Schema.Array(CodeReviewFinding),
  dispositions: Schema.Array(CodeReviewDisposition),
});
export type CodeReviewGetResult = typeof CodeReviewGetResult.Type;

export const CodeReviewListResult = Schema.Struct({
  runs: Schema.Array(CodeReviewRunRecord),
});
export type CodeReviewListResult = typeof CodeReviewListResult.Type;

export const CodeReviewDisposeInput = Schema.Struct({
  state: Schema.Literals(["ACCEPTED", "DISMISSED"]),
  reason: Schema.optionalKey(CodeReviewDismissReason),
  note: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(CodeReviewDispositionActor),
});
export type CodeReviewDisposeInput = typeof CodeReviewDisposeInput.Type;

export const CodeReviewDisposeResult = Schema.Struct({
  finding: CodeReviewFinding,
  disposition: CodeReviewDisposition,
});
export type CodeReviewDisposeResult = typeof CodeReviewDisposeResult.Type;
