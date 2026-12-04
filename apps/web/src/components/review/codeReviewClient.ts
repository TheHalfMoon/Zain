import {
  CodeReviewDisposeInput,
  CodeReviewDisposeResult,
  CodeReviewGetResult,
  CodeReviewListResult,
  CodeReviewStartInput,
  CodeReviewStartResult,
  type CodeReviewFinding,
  type CodeReviewRunRecord,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { useEffect, useSyncExternalStore } from "react";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const ReviewErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    proposalId: Schema.optionalKey(Schema.String),
    logicalOperationId: Schema.optionalKey(Schema.String),
  }),
});

const decodeListResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReviewListResult));
const decodeGetResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReviewGetResult));
const decodeStartResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeReviewStartResult));
const decodeDisposeResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeReviewDisposeResult),
);
const decodeErrorResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ReviewErrorResponseSchema),
);
const encodeStartInput = Schema.encodeSync(CodeReviewStartInput);
const encodeDisposeInput = Schema.encodeSync(CodeReviewDisposeInput);

export class CodeReviewApiError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly proposalId: string | undefined;
  readonly logicalOperationId: string | undefined;

  constructor(input: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus: number;
    readonly proposalId?: string | undefined;
    readonly logicalOperationId?: string | undefined;
  }) {
    super(input.message);
    this.name = "CodeReviewApiError";
    this.code = input.code;
    this.httpStatus = input.httpStatus;
    this.proposalId = input.proposalId;
    this.logicalOperationId = input.logicalOperationId;
  }
}

export interface ProjectCodeReviewSnapshot {
  readonly projectId: string | null;
  readonly runs: ReadonlyArray<CodeReviewRunRecord>;
  readonly activeRun: CodeReviewRunRecord | null;
  readonly findings: ReadonlyArray<CodeReviewFinding>;
  readonly loading: boolean;
  readonly starting: boolean;
  readonly error: string | null;
  readonly approvalProposalId: string | null;
}

const EMPTY_FINDINGS: ReadonlyArray<CodeReviewFinding> = [];
const EMPTY_RUNS: ReadonlyArray<CodeReviewRunRecord> = [];

let currentState: ProjectCodeReviewSnapshot = {
  projectId: null,
  runs: EMPTY_RUNS,
  activeRun: null,
  findings: EMPTY_FINDINGS,
  loading: false,
  starting: false,
  error: null,
  approvalProposalId: null,
};

const listeners = new Set<() => void>();
let activeRequestSeq = 0;

function emitState(next: ProjectCodeReviewSnapshot): void {
  currentState = next;
  for (const listener of listeners) {
    listener();
  }
}

async function throwHttpFailure(status: number, body: string, fallback: string): Promise<never> {
  const parsed = await Effect.runPromise(decodeErrorResponse(body).pipe(Effect.option));
  if (parsed._tag === "Some") {
    const err = parsed.value.error;
    throw new CodeReviewApiError({
      code: err.code,
      message: err.message,
      httpStatus: status,
      proposalId: err.proposalId,
      logicalOperationId: err.logicalOperationId,
    });
  }
  throw new CodeReviewApiError({
    code: `HTTP_${status}`,
    message: `${fallback} (HTTP ${status}).`,
    httpStatus: status,
  });
}

export async function fetchProjectReviewRuns(
  projectId: string,
): Promise<ReadonlyArray<CodeReviewRunRecord>> {
  const url = resolvePrimaryEnvironmentHttpUrl("/api/review/runs", { projectId });
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpFailure(response.status, body, "Unable to list code review runs"),
        );
      }
      const decoded = yield* decodeListResult(body);
      return decoded.runs;
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
}

export async function fetchReviewRunDetail(runId: string): Promise<CodeReviewGetResult> {
  const url = resolvePrimaryEnvironmentHttpUrl(`/api/review/runs/${encodeURIComponent(runId)}`);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpFailure(response.status, body, "Unable to load code review run"),
        );
      }
      return yield* decodeGetResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
}

export async function startProjectReviewRun(
  input: CodeReviewStartInput,
): Promise<CodeReviewStartResult> {
  const payload = encodeStartInput(input);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl("/api/review/runs"),
      ).pipe(HttpClientRequest.bodyJson(payload));
      const response = yield* client.execute(request);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpFailure(response.status, body, "Unable to start code review run"),
        );
      }
      return yield* decodeStartResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
}

export async function disposeProjectFinding(
  findingId: string,
  input: CodeReviewDisposeInput,
): Promise<CodeReviewDisposeResult> {
  const payload = encodeDisposeInput(input);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl(
          `/api/review/findings/${encodeURIComponent(findingId)}/dispose`,
        ),
      ).pipe(HttpClientRequest.bodyJson(payload));
      const response = yield* client.execute(request);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpFailure(response.status, body, "Unable to update finding disposition"),
        );
      }
      return yield* decodeDisposeResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
}

export async function fetchReviewSarifJson(runId: string): Promise<string> {
  const url = resolvePrimaryEnvironmentHttpUrl(
    `/api/review/runs/${encodeURIComponent(runId)}/sarif`,
  );
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpFailure(response.status, body, "Unable to export review SARIF"),
        );
      }
      return body;
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
}

export async function refreshProjectCodeReview(
  projectId: string | null,
  preferredRunId?: string | null,
): Promise<void> {
  const requestSeq = ++activeRequestSeq;
  if (!projectId) {
    emitState({
      projectId: null,
      runs: EMPTY_RUNS,
      activeRun: null,
      findings: EMPTY_FINDINGS,
      loading: false,
      starting: false,
      error: null,
      approvalProposalId: null,
    });
    return;
  }

  const sameProject = currentState.projectId === projectId;
  emitState({
    projectId,
    runs: sameProject ? currentState.runs : EMPTY_RUNS,
    activeRun: sameProject ? currentState.activeRun : null,
    findings: sameProject ? currentState.findings : EMPTY_FINDINGS,
    loading: true,
    starting: sameProject ? currentState.starting : false,
    error: null,
    approvalProposalId: null,
  });

  try {
    const runs = await fetchProjectReviewRuns(projectId);
    if (requestSeq !== activeRequestSeq || currentState.projectId !== projectId) return;
    const selectedRunId =
      preferredRunId && runs.some((run) => run.runId === preferredRunId)
        ? preferredRunId
        : (runs[0]?.runId ?? null);
    if (!selectedRunId) {
      emitState({
        projectId,
        runs,
        activeRun: null,
        findings: EMPTY_FINDINGS,
        loading: false,
        starting: false,
        error: null,
        approvalProposalId: null,
      });
      return;
    }
    const detail = await fetchReviewRunDetail(selectedRunId);
    if (requestSeq !== activeRequestSeq || currentState.projectId !== projectId) return;
    emitState({
      projectId,
      runs,
      activeRun: detail.run,
      findings: detail.findings,
      loading: false,
      starting: false,
      error: null,
      approvalProposalId: null,
    });
  } catch (err) {
    if (requestSeq !== activeRequestSeq || currentState.projectId !== projectId) return;
    const message = err instanceof Error ? err.message : "Failed to load code review runs.";
    const proposalId = err instanceof CodeReviewApiError ? (err.proposalId ?? null) : null;
    emitState({
      projectId,
      runs: sameProject ? currentState.runs : EMPTY_RUNS,
      activeRun: sameProject ? currentState.activeRun : null,
      findings: sameProject ? currentState.findings : EMPTY_FINDINGS,
      loading: false,
      starting: false,
      error: message,
      approvalProposalId: proposalId,
    });
  }
}

export async function runAndStoreProjectReview(
  input: CodeReviewStartInput,
): Promise<CodeReviewStartResult | null> {
  const requestSeq = ++activeRequestSeq;
  const sameProject = currentState.projectId === input.projectId;
  emitState({
    projectId: input.projectId,
    runs: sameProject ? currentState.runs : EMPTY_RUNS,
    activeRun: sameProject ? currentState.activeRun : null,
    findings: sameProject ? currentState.findings : EMPTY_FINDINGS,
    loading: false,
    starting: true,
    error: null,
    approvalProposalId: null,
  });
  try {
    const result = await startProjectReviewRun(input);
    if (requestSeq !== activeRequestSeq || currentState.projectId !== input.projectId) {
      return null;
    }
    const runs = [result.run, ...currentState.runs.filter((run) => run.runId !== result.run.runId)];
    emitState({
      projectId: input.projectId,
      runs,
      activeRun: result.run,
      findings: result.findings,
      loading: false,
      starting: false,
      error: null,
      approvalProposalId: null,
    });
    return result;
  } catch (err) {
    if (requestSeq !== activeRequestSeq || currentState.projectId !== input.projectId) {
      return null;
    }
    const message = err instanceof Error ? err.message : "Failed to start code review run.";
    const proposalId = err instanceof CodeReviewApiError ? (err.proposalId ?? null) : null;
    emitState({
      projectId: input.projectId,
      runs: sameProject ? currentState.runs : EMPTY_RUNS,
      activeRun: sameProject ? currentState.activeRun : null,
      findings: sameProject ? currentState.findings : EMPTY_FINDINGS,
      loading: false,
      starting: false,
      error: message,
      approvalProposalId: proposalId,
    });
    return null;
  }
}

export async function applyFindingDispositionInStore(
  findingId: string,
  input: CodeReviewDisposeInput,
): Promise<boolean> {
  const targetProjectId = currentState.projectId;
  const seqAtStart = activeRequestSeq;
  try {
    const result = await disposeProjectFinding(findingId, input);
    if (activeRequestSeq !== seqAtStart || currentState.projectId !== targetProjectId) {
      return false;
    }
    emitState({
      ...currentState,
      findings: currentState.findings.map((finding) =>
        finding.findingId === findingId ? result.finding : finding,
      ),
      error: null,
    });
    return true;
  } catch (err) {
    if (activeRequestSeq !== seqAtStart || currentState.projectId !== targetProjectId) {
      return false;
    }
    const message = err instanceof Error ? err.message : "Failed to apply finding disposition.";
    const proposalId = err instanceof CodeReviewApiError ? (err.proposalId ?? null) : null;
    emitState({
      ...currentState,
      error: message,
      approvalProposalId: proposalId,
    });
    return false;
  }
}

export function clearCodeReviewClientStoreForTest(): void {
  activeRequestSeq += 1;
  emitState({
    projectId: null,
    runs: EMPTY_RUNS,
    activeRun: null,
    findings: EMPTY_FINDINGS,
    loading: false,
    starting: false,
    error: null,
    approvalProposalId: null,
  });
}

export function setCodeReviewSnapshotForTest(snapshot: Partial<ProjectCodeReviewSnapshot>): void {
  activeRequestSeq += 1;
  emitState({
    ...currentState,
    ...snapshot,
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ProjectCodeReviewSnapshot {
  return currentState;
}

export function useProjectCodeReview(projectId: string | null): ProjectCodeReviewSnapshot {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- loads the selected project's review runs when projectId changes
  useEffect(() => {
    if (projectId !== null && currentState.projectId !== projectId) {
      void refreshProjectCodeReview(projectId);
    }
  }, [projectId]);
  if (snapshot.projectId === projectId) {
    return snapshot;
  }
  return {
    projectId,
    runs: EMPTY_RUNS,
    activeRun: null,
    findings: EMPTY_FINDINGS,
    loading: false,
    starting: false,
    error: null,
    approvalProposalId: null,
  };
}

function normalizeRelativeComparisonPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

const filteredFindingsCache = new WeakMap<
  ReadonlyArray<CodeReviewFinding>,
  Map<string, ReadonlyArray<CodeReviewFinding>>
>();

export function useProjectReviewFindings(
  projectId: string | null,
  relativePath: string | null,
): ReadonlyArray<CodeReviewFinding> {
  const snapshot = useProjectCodeReview(projectId);
  if (!relativePath) return EMPTY_FINDINGS;
  const target = normalizeRelativeComparisonPath(relativePath);
  let byPath = filteredFindingsCache.get(snapshot.findings);
  if (!byPath) {
    byPath = new Map();
    filteredFindingsCache.set(snapshot.findings, byPath);
  }
  const cached = byPath.get(target);
  if (cached !== undefined) return cached;
  const filtered = snapshot.findings.filter(
    (finding) =>
      normalizeRelativeComparisonPath(finding.path) === target &&
      finding.state !== "DISMISSED" &&
      finding.state !== "STALE",
  );
  const stable = filtered.length === 0 ? EMPTY_FINDINGS : filtered;
  byPath.set(target, stable);
  return stable;
}
