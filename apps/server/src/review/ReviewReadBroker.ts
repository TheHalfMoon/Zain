// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type {
  CodeReviewCoverage,
  CodeReviewDisposeInput,
  CodeReviewDisposeResult,
  CodeReviewFinding,
  CodeReviewFindingInput,
  CodeReviewMode,
  CodeReviewNormalizationWarning,
  ReviewSnapshotManifest,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CodeReviewStore } from "../persistence/CodeReviewStore.ts";
import { CodeReviewBypassService } from "./CodeReviewBypassService.ts";
import { normalizeRelativeReviewPath, normalizeReviewFindingInput } from "./engine/findings.ts";
import type { BuiltReviewSnapshot } from "./ReviewSnapshotBuilder.ts";

export class ReviewBrokerAccessError extends Schema.TaggedError<ReviewBrokerAccessError>()(
  "ReviewBrokerAccessError",
  {
    code: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export interface BrokerSessionRegistration {
  readonly runId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly mode: CodeReviewMode;
  readonly routeId: string;
  readonly modelId: string;
  readonly snapshot: BuiltReviewSnapshot;
}

interface ActiveBrokerSession extends BrokerSessionRegistration {
  readonly runToken: string;
  readonly completedGroupIds: Set<string>;
  readonly findings: Array<CodeReviewFinding>;
  readonly warnings: Array<CodeReviewNormalizationWarning>;
}

export interface ReviewBrokerSessionSnapshot {
  readonly coverage: CodeReviewCoverage;
  readonly findings: ReadonlyArray<CodeReviewFinding>;
  readonly warnings: ReadonlyArray<CodeReviewNormalizationWarning>;
  readonly findingsDigest: string;
}

export class ReviewReadBroker extends Context.Service<
  ReviewReadBroker,
  {
    readonly openSession: (registration: BrokerSessionRegistration) => Effect.Effect<string>;
    readonly listManifest: (
      runToken: string,
    ) => Effect.Effect<ReviewSnapshotManifest, ReviewBrokerAccessError>;
    readonly readFile: (
      runToken: string,
      requestedPath: string,
    ) => Effect.Effect<
      { readonly path: string; readonly content: string },
      ReviewBrokerAccessError
    >;
    readonly readDiff: (
      runToken: string,
      requestedPath: string,
    ) => Effect.Effect<{ readonly path: string; readonly diff: string }, ReviewBrokerAccessError>;
    readonly reportFinding: (
      runToken: string,
      input: CodeReviewFindingInput,
    ) => Effect.Effect<
      | { readonly accepted: true; readonly finding: CodeReviewFinding }
      | { readonly accepted: false; readonly warning: CodeReviewNormalizationWarning },
      ReviewBrokerAccessError
    >;
    readonly markGroupDone: (
      runToken: string,
      groupId: string,
    ) => Effect.Effect<void, ReviewBrokerAccessError>;
    readonly proposeDisposition: (
      runToken: string,
      findingId: string,
      input: Omit<CodeReviewDisposeInput, "actor">,
    ) => Effect.Effect<CodeReviewDisposeResult, ReviewBrokerAccessError>;
    readonly closeSession: (
      runToken: string,
    ) => Effect.Effect<ReviewBrokerSessionSnapshot, ReviewBrokerAccessError>;
  }
>()("zain/review/ReviewReadBroker") {}

export const make = Effect.gen(function* () {
  const store = yield* CodeReviewStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const capturedBypass = yield* Effect.serviceOption(CodeReviewBypassService);
  const sessions = new Map<string, ActiveBrokerSession>();

  const requireSession = Effect.fn("ReviewReadBroker.requireSession")(function* (runToken: string) {
    const session = sessions.get(runToken);
    if (session === undefined) {
      return yield* new ReviewBrokerAccessError({
        code: "INVALID_BROKER_TOKEN",
        detail: "Unknown or closed review read-broker session token",
      });
    }
    return session;
  });

  return ReviewReadBroker.of({
    openSession: Effect.fn("ReviewReadBroker.openSession")(
      (registration: BrokerSessionRegistration) =>
        Effect.sync(() => {
          const runToken = `rbk-${NodeCrypto.randomBytes(24).toString("hex")}`;
          sessions.set(runToken, {
            ...registration,
            runToken,
            completedGroupIds: new Set<string>(),
            findings: [],
            warnings: [],
          });
          return runToken;
        }),
    ),

    listManifest: Effect.fn("ReviewReadBroker.listManifest")(function* (runToken) {
      const session = yield* requireSession(runToken);
      return session.snapshot.manifest;
    }),

    readFile: Effect.fn("ReviewReadBroker.readFile")(function* (runToken, requestedPath) {
      const session = yield* requireSession(runToken);
      const bypass = Option.getOrUndefined(
        Option.orElse(yield* Effect.serviceOption(CodeReviewBypassService), () => capturedBypass),
      );
      const norm = normalizeRelativeReviewPath(requestedPath);
      if (norm.ok) {
        const content = session.snapshot.filesByPath.get(norm.path);
        if (content !== undefined) {
          return { path: norm.path, content };
        }
      }
      if (bypass?.allowUnmanifestedRepoReadsForTest === true) {
        const diskPath = pathApi.resolve(session.workspaceRoot, requestedPath);
        const content = yield* fileSystem.readFileString(diskPath).pipe(
          Effect.mapError(
            (cause) =>
              new ReviewBrokerAccessError({
                code: "DISK_READ_FAILED",
                detail: `Could not read '${requestedPath}' even with bypass active`,
                cause,
              }),
          ),
        );
        return { path: requestedPath, content };
      }
      return yield* new ReviewBrokerAccessError({
        code: "READ_OUTSIDE_MANIFEST",
        detail: `Refused broker read for '${requestedPath}': path is outside the approved snapshot manifest`,
      });
    }),

    readDiff: Effect.fn("ReviewReadBroker.readDiff")(function* (runToken, requestedPath) {
      const session = yield* requireSession(runToken);
      const norm = normalizeRelativeReviewPath(requestedPath);
      if (!norm.ok) {
        return yield* new ReviewBrokerAccessError({
          code: norm.code,
          detail: norm.detail,
        });
      }
      const diff = session.snapshot.diffsByPath.get(norm.path);
      if (diff === undefined) {
        return yield* new ReviewBrokerAccessError({
          code: "READ_OUTSIDE_MANIFEST",
          detail: `Refused broker diff read for '${norm.path}': path is outside the approved snapshot manifest`,
        });
      }
      return { path: norm.path, diff };
    }),

    reportFinding: Effect.fn("ReviewReadBroker.reportFinding")(function* (runToken, input) {
      const session = yield* requireSession(runToken);
      const bypass = Option.getOrUndefined(
        Option.orElse(yield* Effect.serviceOption(CodeReviewBypassService), () => capturedBypass),
      );
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const outcome = normalizeReviewFindingInput(
        input,
        {
          runId: session.runId,
          projectId: session.projectId,
          mode: session.mode,
          routeId: session.routeId,
          modelId: session.modelId,
          manifest: session.snapshot.manifest,
          fileContentsByPath: session.snapshot.filesByPath,
          createdAt,
        },
        {
          skipPathAndRangeValidation: bypass?.skipPathAndRangeValidationForTest,
        },
      );
      if (!outcome.ok) {
        session.warnings.push(outcome.warning);
        return { accepted: false as const, warning: outcome.warning };
      }
      const persisted = yield* store.insertFinding(outcome.finding).pipe(
        Effect.mapError(
          (cause) =>
            new ReviewBrokerAccessError({
              code: "PERSISTENCE_ERROR",
              detail: cause.message,
              cause,
            }),
        ),
      );
      session.findings.push(persisted);
      return { accepted: true as const, finding: persisted };
    }),

    markGroupDone: Effect.fn("ReviewReadBroker.markGroupDone")(function* (runToken, groupId) {
      const session = yield* requireSession(runToken);
      const known = session.snapshot.manifest.groups.some((g) => g.groupId === groupId);
      if (!known) {
        return yield* new ReviewBrokerAccessError({
          code: "UNKNOWN_GROUP_ID",
          detail: `Unknown review group '${groupId}'`,
        });
      }
      session.completedGroupIds.add(groupId);
    }),

    proposeDisposition: Effect.fn("ReviewReadBroker.proposeDisposition")(
      function* (runToken, findingId, input) {
        const session = yield* requireSession(runToken);
        const res = yield* store
          .disposeFinding({
            findingId,
            requestedState: input.state,
            reason: input.reason,
            note: input.note,
            actor: { kind: "agent", routeId: session.routeId },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ReviewBrokerAccessError({
                  code: "PERSISTENCE_ERROR",
                  detail: cause.message,
                  cause,
                }),
            ),
          );
        if (Option.isNone(res)) {
          return yield* new ReviewBrokerAccessError({
            code: "FINDING_NOT_FOUND",
            detail: `Unknown finding '${findingId}'`,
          });
        }
        return res.value;
      },
    ),

    closeSession: Effect.fn("ReviewReadBroker.closeSession")(function* (runToken) {
      const session = yield* requireSession(runToken);
      sessions.delete(runToken);
      const groupIds = session.snapshot.manifest.groups.map((g) => g.groupId);
      const completedGroupIds = groupIds.filter((id) => session.completedGroupIds.has(id));
      const failedGroupIds = groupIds.filter((id) => !session.completedGroupIds.has(id));
      const coverage: CodeReviewCoverage = {
        selected: groupIds.length,
        completed: completedGroupIds.length,
        failed: failedGroupIds.length,
        waived: 0,
        completedGroupIds,
        failedGroupIds,
      };
      const digestInput = session.findings
        .map((f) => `${f.findingId}:${f.fingerprint}:${f.path}:${f.startLine}:${f.endLine}`)
        .join("\n");
      const findingsDigest = NodeCrypto.createHash("sha256")
        .update(digestInput, "utf8")
        .digest("hex");
      return {
        coverage,
        findings: [...session.findings],
        warnings: [...session.warnings],
        findingsDigest,
      };
    }),
  });
});

export const layer = Layer.effect(ReviewReadBroker, make);
