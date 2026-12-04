// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  CodeReviewCategory,
  CodeReviewCoverage,
  CodeReviewDismissReason,
  CodeReviewDisposition,
  CodeReviewDispositionActor,
  CodeReviewDispositionState,
  CodeReviewDisposeResult,
  CodeReviewFinding,
  CodeReviewFindingAnchor,
  CodeReviewMode,
  CodeReviewNormalizationWarning,
  CodeReviewRuleSource,
  CodeReviewRunRecord,
  CodeReviewRunStatus,
  CodeReviewSeverity,
  ReviewSnapshotManifest,
} from "@thehalfmoon/contracts";

import { CodeReviewBypassService } from "../review/CodeReviewBypassService.ts";
import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

const decodeManifestJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ReviewSnapshotManifest),
);
const encodeManifestJson = Schema.encodeEffect(Schema.fromJsonString(ReviewSnapshotManifest));
const decodeCoverageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReviewCoverage));
const encodeCoverageJson = Schema.encodeEffect(Schema.fromJsonString(CodeReviewCoverage));
const decodeWarningsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(CodeReviewNormalizationWarning)),
);
const encodeWarningsJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(CodeReviewNormalizationWarning)),
);
const decodeAnchorJson = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReviewFindingAnchor));
const encodeAnchorJson = Schema.encodeEffect(Schema.fromJsonString(CodeReviewFindingAnchor));

const RuleJsonSchema = Schema.Struct({
  source: CodeReviewRuleSource,
  pattern: Schema.String,
});
const decodeRuleJson = Schema.decodeUnknownEffect(Schema.fromJsonString(RuleJsonSchema));
const encodeRuleJson = Schema.encodeEffect(Schema.fromJsonString(RuleJsonSchema));

const ProducerJsonSchema = Schema.Struct({
  mode: CodeReviewMode,
  routeId: Schema.String,
  modelId: Schema.String,
  groupId: Schema.String,
});
const decodeProducerJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ProducerJsonSchema));
const encodeProducerJson = Schema.encodeEffect(Schema.fromJsonString(ProducerJsonSchema));

const decodeRunMode = Schema.decodeUnknownEffect(CodeReviewMode);
const decodeRunStatus = Schema.decodeUnknownEffect(CodeReviewRunStatus);
const decodeCategory = Schema.decodeUnknownEffect(CodeReviewCategory);
const decodeSeverity = Schema.decodeUnknownEffect(CodeReviewSeverity);
const decodeDispositionState = Schema.decodeUnknownEffect(CodeReviewDispositionState);
const decodeDismissReason = Schema.decodeUnknownEffect(CodeReviewDismissReason);
const decodeActorKind = Schema.decodeUnknownEffect(Schema.Literals(["user", "agent"]));

interface RunRow {
  readonly run_id: string;
  readonly project_id: string;
  readonly mode: string;
  readonly status: string;
  readonly base_oid: string | null;
  readonly head_oid: string;
  readonly route_id: string;
  readonly provider_family: string;
  readonly model_id: string;
  readonly is_local_route: number;
  readonly manifest_json: string;
  readonly manifest_sha256: string;
  readonly coverage_json: string;
  readonly warnings_json: string;
  readonly core_grant_id: string | null;
  readonly core_dispatch_id: string | null;
  readonly findings_digest: string;
  readonly started_at: string;
  readonly ended_at: string | null;
}

interface FindingRow {
  readonly finding_id: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly fingerprint: string;
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly category: string;
  readonly severity: string;
  readonly confidence: number | null;
  readonly content: string;
  readonly existing_code: string | null;
  readonly suggestion_code: string | null;
  readonly anchor_json: string;
  readonly rule_json: string;
  readonly producer_json: string;
  readonly previously_dismissed_id: string | null;
  readonly created_at: string;
  readonly latest_state?: string | null;
}

interface DispositionRow {
  readonly disposition_id: string;
  readonly finding_id: string;
  readonly project_id: string;
  readonly fingerprint: string;
  readonly state: string;
  readonly reason: string | null;
  readonly note: string | null;
  readonly actor_kind: string;
  readonly actor_route_id: string | null;
  readonly created_at: string;
}

const SEVERITY_RANK: Readonly<Record<CodeReviewSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const RESOLVED_DISPOSITION_STATES = new Set<CodeReviewDispositionState>(["DISMISSED", "VERIFIED"]);

export type CodeReviewStoreError = PersistenceSqlError | PersistenceDecodeError;

function mapDecodeError(operation: string, cause: Schema.SchemaError): PersistenceDecodeError {
  return PersistenceDecodeError.fromSchemaError(operation, cause);
}

export class CodeReviewStore extends Context.Service<
  CodeReviewStore,
  {
    readonly recordRun: (run: CodeReviewRunRecord) => Effect.Effect<void, CodeReviewStoreError>;
    readonly updateRun: (run: CodeReviewRunRecord) => Effect.Effect<void, CodeReviewStoreError>;
    readonly getRun: (
      runId: string,
    ) => Effect.Effect<Option.Option<CodeReviewRunRecord>, CodeReviewStoreError>;
    readonly listRuns: (
      projectId?: string | undefined,
      limit?: number | undefined,
    ) => Effect.Effect<ReadonlyArray<CodeReviewRunRecord>, CodeReviewStoreError>;
    readonly insertFinding: (
      finding: CodeReviewFinding,
    ) => Effect.Effect<CodeReviewFinding, CodeReviewStoreError>;
    readonly listFindingsForRun: (
      runId: string,
    ) => Effect.Effect<ReadonlyArray<CodeReviewFinding>, CodeReviewStoreError>;
    readonly getFinding: (
      findingId: string,
    ) => Effect.Effect<Option.Option<CodeReviewFinding>, CodeReviewStoreError>;
    readonly listDispositionsForRun: (
      runId: string,
    ) => Effect.Effect<ReadonlyArray<CodeReviewDisposition>, CodeReviewStoreError>;
    readonly disposeFinding: (input: {
      readonly findingId: string;
      readonly requestedState: "ACCEPTED" | "DISMISSED";
      readonly reason?: CodeReviewDismissReason | undefined;
      readonly note?: string | undefined;
      readonly actor: CodeReviewDispositionActor;
      readonly createdAt?: string | undefined;
    }) => Effect.Effect<Option.Option<CodeReviewDisposeResult>, CodeReviewStoreError>;
    readonly hasUnresolvedFindingsAtOrAbove: (input: {
      readonly runId: string;
      readonly minSeverity: CodeReviewSeverity;
    }) => Effect.Effect<boolean, CodeReviewStoreError>;
  }
>()("zain/persistence/CodeReviewStore") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const capturedBypass = yield* Effect.serviceOption(CodeReviewBypassService);

  const decodeRunRow = Effect.fn("CodeReviewStore.decodeRunRow")(function* (row: RunRow) {
    const mode = yield* decodeRunMode(row.mode).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.mode", cause)),
    );
    const status = yield* decodeRunStatus(row.status).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.status", cause)),
    );
    const manifest = yield* decodeManifestJson(row.manifest_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.manifest", cause)),
    );
    const coverage = yield* decodeCoverageJson(row.coverage_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.coverage", cause)),
    );
    const warnings = yield* decodeWarningsJson(row.warnings_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.warnings", cause)),
    );
    return {
      runId: row.run_id,
      projectId: row.project_id,
      mode,
      status,
      baseOid: row.base_oid,
      headOid: row.head_oid,
      routeId: row.route_id,
      providerFamily: row.provider_family,
      modelId: row.model_id,
      isLocalRoute: row.is_local_route === 1,
      manifest,
      coverage,
      warnings,
      coreGrantId: row.core_grant_id,
      coreDispatchId: row.core_dispatch_id,
      findingsDigest: row.findings_digest,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    } satisfies CodeReviewRunRecord;
  });

  const decodeFindingRow = Effect.fn("CodeReviewStore.decodeFindingRow")(function* (
    row: FindingRow,
  ) {
    const category = yield* decodeCategory(row.category).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.category", cause)),
    );
    const severity = yield* decodeSeverity(row.severity).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.severity", cause)),
    );
    const anchor = yield* decodeAnchorJson(row.anchor_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.anchor", cause)),
    );
    const rule = yield* decodeRuleJson(row.rule_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.rule", cause)),
    );
    const producer = yield* decodeProducerJson(row.producer_json).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.producer", cause)),
    );
    const state = row.latest_state
      ? yield* decodeDispositionState(row.latest_state).pipe(
          Effect.mapError((cause) => mapDecodeError("CodeReviewStore.findingState", cause)),
        )
      : ("OPEN" as const);
    return {
      findingId: row.finding_id,
      runId: row.run_id,
      projectId: row.project_id,
      fingerprint: row.fingerprint,
      path: row.path,
      startLine: row.start_line,
      endLine: row.end_line,
      category,
      severity,
      confidence: row.confidence,
      content: row.content,
      ...(row.existing_code !== null ? { existingCode: row.existing_code } : {}),
      ...(row.suggestion_code !== null ? { suggestionCode: row.suggestion_code } : {}),
      anchor,
      rule,
      producer,
      state,
      previouslyDismissedId: row.previously_dismissed_id,
      createdAt: row.created_at,
    } satisfies CodeReviewFinding;
  });

  const decodeDispositionRow = Effect.fn("CodeReviewStore.decodeDispositionRow")(function* (
    row: DispositionRow,
  ) {
    const state = yield* decodeDispositionState(row.state).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.dispState", cause)),
    );
    const reason =
      row.reason !== null
        ? yield* decodeDismissReason(row.reason).pipe(
            Effect.mapError((cause) => mapDecodeError("CodeReviewStore.dispReason", cause)),
          )
        : undefined;
    const actorKind = yield* decodeActorKind(row.actor_kind).pipe(
      Effect.mapError((cause) => mapDecodeError("CodeReviewStore.actorKind", cause)),
    );
    return {
      dispositionId: row.disposition_id,
      findingId: row.finding_id,
      projectId: row.project_id,
      fingerprint: row.fingerprint,
      state,
      ...(reason !== undefined ? { reason } : {}),
      ...(row.note !== null ? { note: row.note } : {}),
      actor: {
        kind: actorKind,
        ...(row.actor_route_id !== null ? { routeId: row.actor_route_id } : {}),
      },
      createdAt: row.created_at,
    } satisfies CodeReviewDisposition;
  });

  const upsertRun = Effect.fn("CodeReviewStore.upsertRun")(function* (
    run: CodeReviewRunRecord,
    operation: string,
  ) {
    const manifestJson = yield* encodeManifestJson(run.manifest).pipe(
      Effect.mapError((cause) => mapDecodeError(operation, cause)),
    );
    const coverageJson = yield* encodeCoverageJson(run.coverage).pipe(
      Effect.mapError((cause) => mapDecodeError(operation, cause)),
    );
    const warningsJson = yield* encodeWarningsJson(run.warnings).pipe(
      Effect.mapError((cause) => mapDecodeError(operation, cause)),
    );
    yield* sql`
      INSERT INTO code_review_runs (
        run_id, project_id, mode, status, base_oid, head_oid,
        route_id, provider_family, model_id, is_local_route,
        manifest_json, manifest_sha256, coverage_json, warnings_json,
        core_grant_id, core_dispatch_id, findings_digest, started_at, ended_at
      ) VALUES (
        ${run.runId}, ${run.projectId}, ${run.mode}, ${run.status}, ${run.baseOid}, ${run.headOid},
        ${run.routeId}, ${run.providerFamily}, ${run.modelId}, ${run.isLocalRoute ? 1 : 0},
        ${manifestJson}, ${run.manifest.manifestSha256}, ${coverageJson}, ${warningsJson},
        ${run.coreGrantId}, ${run.coreDispatchId}, ${run.findingsDigest}, ${run.startedAt}, ${run.endedAt}
      )
      ON CONFLICT (run_id) DO UPDATE SET
        status = excluded.status,
        coverage_json = excluded.coverage_json,
        warnings_json = excluded.warnings_json,
        core_grant_id = excluded.core_grant_id,
        core_dispatch_id = excluded.core_dispatch_id,
        findings_digest = excluded.findings_digest,
        ended_at = excluded.ended_at
    `.pipe(Effect.mapError((cause) => new PersistenceSqlError({ operation, cause })));
  });

  const getFindingInternal: CodeReviewStore["Service"]["getFinding"] = Effect.fn(
    "CodeReviewStore.getFinding",
  )(function* (findingId) {
    const rows = yield* sql<FindingRow>`
      SELECT
        f.*,
        (
          SELECT d.state
          FROM code_review_dispositions d
          WHERE d.finding_id = f.finding_id
          ORDER BY d.created_at DESC, d.rowid DESC
          LIMIT 1
        ) AS latest_state
      FROM code_review_findings f
      WHERE f.finding_id = ${findingId}
      LIMIT 1
    `.pipe(Effect.mapError((cause) => new PersistenceSqlError({ operation: "getFinding", cause })));
    const first = rows[0];
    if (first === undefined) return Option.none();
    return Option.some(yield* decodeFindingRow(first));
  });

  const listFindingsForRunInternal: CodeReviewStore["Service"]["listFindingsForRun"] = Effect.fn(
    "CodeReviewStore.listFindingsForRun",
  )(function* (runId) {
    const rows = yield* sql<FindingRow>`
      SELECT
        f.*,
        (
          SELECT d.state
          FROM code_review_dispositions d
          WHERE d.finding_id = f.finding_id
          ORDER BY d.created_at DESC, d.rowid DESC
          LIMIT 1
        ) AS latest_state
      FROM code_review_findings f
      WHERE f.run_id = ${runId}
      ORDER BY f.created_at ASC, f.rowid ASC
    `.pipe(
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "listFindingsForRun", cause }),
      ),
    );
    return yield* Effect.forEach(rows, decodeFindingRow);
  });

  return CodeReviewStore.of({
    recordRun: Effect.fn("CodeReviewStore.recordRun")(function (run) {
      return upsertRun(run, "recordRun");
    }),
    updateRun: Effect.fn("CodeReviewStore.updateRun")(function (run) {
      return upsertRun(run, "updateRun");
    }),
    getRun: Effect.fn("CodeReviewStore.getRun")(function* (runId) {
      const rows = yield* sql<RunRow>`
        SELECT * FROM code_review_runs WHERE run_id = ${runId} LIMIT 1
      `.pipe(Effect.mapError((cause) => new PersistenceSqlError({ operation: "getRun", cause })));
      const first = rows[0];
      if (first === undefined) return Option.none();
      return Option.some(yield* decodeRunRow(first));
    }),
    listRuns: Effect.fn("CodeReviewStore.listRuns")(function* (projectId, limit = 50) {
      const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      const rows =
        projectId !== undefined
          ? yield* sql<RunRow>`
              SELECT * FROM code_review_runs
              WHERE project_id = ${projectId}
              ORDER BY started_at DESC, rowid DESC
              LIMIT ${boundedLimit}
            `.pipe(
              Effect.mapError((cause) => new PersistenceSqlError({ operation: "listRuns", cause })),
            )
          : yield* sql<RunRow>`
              SELECT * FROM code_review_runs
              ORDER BY started_at DESC, rowid DESC
              LIMIT ${boundedLimit}
            `.pipe(
              Effect.mapError((cause) => new PersistenceSqlError({ operation: "listRuns", cause })),
            );
      return yield* Effect.forEach(rows, decodeRunRow);
    }),
    insertFinding: Effect.fn("CodeReviewStore.insertFinding")(function* (finding) {
      const anchorJson = yield* encodeAnchorJson(finding.anchor).pipe(
        Effect.mapError((cause) => mapDecodeError("insertFinding.anchor", cause)),
      );
      const ruleJson = yield* encodeRuleJson(finding.rule).pipe(
        Effect.mapError((cause) => mapDecodeError("insertFinding.rule", cause)),
      );
      const producerJson = yield* encodeProducerJson(finding.producer).pipe(
        Effect.mapError((cause) => mapDecodeError("insertFinding.producer", cause)),
      );

      // R14 §5.6 false-positive learning: flag matching prior user `DISMISSED` (`false_positive`).
      const priorRows = yield* sql<{ readonly disposition_id: string }>`
        SELECT disposition_id
        FROM code_review_dispositions
        WHERE project_id = ${finding.projectId}
          AND fingerprint = ${finding.fingerprint}
          AND state = 'DISMISSED'
          AND reason = 'false_positive'
          AND actor_kind = 'user'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new PersistenceSqlError({ operation: "insertFinding.priorFp", cause }),
        ),
      );
      const previouslyDismissedId =
        priorRows[0]?.disposition_id ?? finding.previouslyDismissedId ?? null;

      yield* sql`
        INSERT INTO code_review_findings (
          finding_id, run_id, project_id, fingerprint, path, start_line, end_line,
          category, severity, confidence, content, existing_code, suggestion_code,
          anchor_json, rule_json, producer_json, previously_dismissed_id, created_at
        ) VALUES (
          ${finding.findingId}, ${finding.runId}, ${finding.projectId}, ${finding.fingerprint},
          ${finding.path}, ${finding.startLine}, ${finding.endLine},
          ${finding.category}, ${finding.severity}, ${finding.confidence}, ${finding.content},
          ${finding.existingCode ?? null}, ${finding.suggestionCode ?? null},
          ${anchorJson}, ${ruleJson}, ${producerJson}, ${previouslyDismissedId}, ${finding.createdAt}
        )
      `.pipe(
        Effect.mapError((cause) => new PersistenceSqlError({ operation: "insertFinding", cause })),
      );
      return {
        ...finding,
        previouslyDismissedId,
      };
    }),
    listFindingsForRun: listFindingsForRunInternal,
    getFinding: getFindingInternal,
    listDispositionsForRun: Effect.fn("CodeReviewStore.listDispositionsForRun")(function* (runId) {
      const rows = yield* sql<DispositionRow>`
        SELECT d.*
        FROM code_review_dispositions d
        INNER JOIN code_review_findings f ON f.finding_id = d.finding_id
        WHERE f.run_id = ${runId}
        ORDER BY d.created_at ASC, d.rowid ASC
      `.pipe(
        Effect.mapError(
          (cause) => new PersistenceSqlError({ operation: "listDispositionsForRun", cause }),
        ),
      );
      return yield* Effect.forEach(rows, decodeDispositionRow);
    }),
    disposeFinding: Effect.fn("CodeReviewStore.disposeFinding")(function* (input) {
      const existing = yield* getFindingInternal(input.findingId);
      if (Option.isNone(existing)) {
        return Option.none();
      }
      const bypass = Option.getOrUndefined(
        Option.orElse(yield* Effect.serviceOption(CodeReviewBypassService), () => capturedBypass),
      );
      // ZCR-T12: agent dismissals are proposals only unless user confirms (or test mutant flips guard).
      const effectiveState: CodeReviewDispositionState =
        input.actor.kind === "agent" && bypass?.autoConfirmAgentDismissalsForTest !== true
          ? input.requestedState === "DISMISSED"
            ? "PROPOSED_DISMISSED"
            : "PROPOSED_ACCEPTED"
          : input.requestedState;

      const dispositionId = `dsp-${NodeCrypto.randomUUID()}`;
      const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
      const targetFinding = existing.value;

      yield* sql`
        INSERT INTO code_review_dispositions (
          disposition_id, finding_id, project_id, fingerprint, state, reason, note,
          actor_kind, actor_route_id, created_at
        ) VALUES (
          ${dispositionId}, ${targetFinding.findingId}, ${targetFinding.projectId},
          ${targetFinding.fingerprint}, ${effectiveState}, ${input.reason ?? null},
          ${input.note ?? null}, ${input.actor.kind}, ${input.actor.routeId ?? null}, ${createdAt}
        )
      `.pipe(
        Effect.mapError((cause) => new PersistenceSqlError({ operation: "disposeFinding", cause })),
      );

      const updatedFinding: CodeReviewFinding = {
        ...targetFinding,
        state: effectiveState,
      };
      const disposition: CodeReviewDisposition = {
        dispositionId,
        findingId: targetFinding.findingId,
        projectId: targetFinding.projectId,
        fingerprint: targetFinding.fingerprint,
        state: effectiveState,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        actor: input.actor,
        createdAt,
      };
      return Option.some({ finding: updatedFinding, disposition });
    }),
    hasUnresolvedFindingsAtOrAbove: Effect.fn("CodeReviewStore.hasUnresolvedFindingsAtOrAbove")(
      function* (input) {
        const minRank = SEVERITY_RANK[input.minSeverity];
        const findings = yield* listFindingsForRunInternal(input.runId);
        return findings.some(
          (f) => SEVERITY_RANK[f.severity] >= minRank && !RESOLVED_DISPOSITION_STATES.has(f.state),
        );
      },
    ),
  });
});

export const layer = Layer.effect(CodeReviewStore, make);
