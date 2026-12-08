// @effect-diagnostics nodeBuiltinImport:off - NativeEngineBrainService hosts SQLite FTS5 Brain state cleanly under Effect resource scoping.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  NativeEngineBrainStore,
  type BrainMemoryInput,
  type BrainSearchHit,
  type BrainSearchResult,
} from "./NativeEngineBrainStore.ts";

export class NativeEngineBrainError extends Schema.TaggedError<NativeEngineBrainError>()(
  "NativeEngineBrainError",
  {
    code: Schema.String,
    detail: Schema.String,
    httpStatus: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `NativeEngineBrainError(${this.code}): ${this.detail}`;
  }
}

export const isNativeEngineBrainError = Schema.is(NativeEngineBrainError);

export interface NativeEngineBrainServiceShape {
  readonly dbPath: string;
  readonly store: NativeEngineBrainStore;
  readonly upsertMemory: (
    entry: BrainMemoryInput,
  ) => Effect.Effect<{ readonly id: string; readonly projectId: string }, NativeEngineBrainError>;
  readonly searchMemories: (input: {
    readonly projectId: string;
    readonly query: string;
    readonly limit?: number | undefined;
    readonly category?: string | undefined;
  }) => Effect.Effect<BrainSearchResult, NativeEngineBrainError>;
  readonly listRecentMemories: (input: {
    readonly projectId: string;
    readonly limit?: number | undefined;
    readonly category?: string | undefined;
  }) => Effect.Effect<ReadonlyArray<BrainSearchHit>, NativeEngineBrainError>;
  readonly linkMemories: (input: {
    readonly projectId: string;
    readonly fromId: string;
    readonly toId: string;
    readonly kind: string;
    readonly weight?: number | undefined;
  }) => Effect.Effect<void, NativeEngineBrainError>;
  readonly deleteMemory: (input: {
    readonly projectId: string;
    readonly id: string;
  }) => Effect.Effect<{ readonly deleted: boolean }, NativeEngineBrainError>;
  readonly countMemories: (projectId: string) => Effect.Effect<number, NativeEngineBrainError>;
}

function makeBrainServiceInstance(
  dbPath: string,
  store: NativeEngineBrainStore,
): NativeEngineBrainServiceShape {
  const wrapSync = <T>(
    code: string,
    fn: () => T,
    httpStatus: number = 400,
  ): Effect.Effect<T, NativeEngineBrainError> =>
    Effect.try({
      try: fn,
      catch: (err) =>
        isNativeEngineBrainError(err)
          ? err
          : new NativeEngineBrainError({
              code,
              detail: err instanceof Error ? err.message : String(err),
              httpStatus,
            }),
    });

  return {
    dbPath,
    store,
    upsertMemory: (entry) =>
      wrapSync("BRAIN_UPSERT_FAILED", () => {
        store.upsert(entry);
        return { id: entry.id.trim(), projectId: entry.projectId.trim() };
      }),
    searchMemories: (input) => wrapSync("BRAIN_SEARCH_FAILED", () => store.search(input)),
    listRecentMemories: (input) => wrapSync("BRAIN_RECENT_FAILED", () => store.listRecent(input)),
    linkMemories: (input) =>
      wrapSync("BRAIN_LINK_FAILED", () => {
        store.link(input.projectId, input.fromId, input.toId, input.kind, input.weight);
      }),
    deleteMemory: (input) =>
      wrapSync("BRAIN_DELETE_FAILED", () => ({
        deleted: store.deleteMemory(input.projectId, input.id),
      })),
    countMemories: (projectId) => wrapSync("BRAIN_COUNT_FAILED", () => store.count(projectId)),
  };
}

export class NativeEngineBrainService extends Context.Service<
  NativeEngineBrainService,
  NativeEngineBrainServiceShape
>()("zain/nativeEngine/NativeEngineBrainService") {
  static readonly layerAtPath = (dbPath: string): Layer.Layer<NativeEngineBrainService> =>
    Layer.effect(
      NativeEngineBrainService,
      Effect.acquireRelease(
        Effect.sync(() => {
          const resolved = NodePath.resolve(dbPath);
          const store = NativeEngineBrainStore.open(resolved);
          return NativeEngineBrainService.of(makeBrainServiceInstance(resolved, store));
        }),
        (service) =>
          Effect.sync(() => {
            try {
              service.store.close();
            } catch {
              // Ignore close errors during shutdown.
            }
          }),
      ),
    );

  static readonly layer = Layer.effect(
    NativeEngineBrainService,
    Effect.gen(function* () {
      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const dbPath = Option.isSome(serverConfigOpt)
        ? NodePath.join(serverConfigOpt.value.stateDir, "brain", "zain-brain.sqlite")
        : NodePath.join(NodeOS.tmpdir(), "zain-brain", "zain-brain.sqlite");
      const resolved = NodePath.resolve(dbPath);
      const store = yield* Effect.acquireRelease(
        Effect.sync(() => NativeEngineBrainStore.open(resolved)),
        (opened) =>
          Effect.sync(() => {
            try {
              opened.close();
            } catch {
              // Ignore close errors during shutdown.
            }
          }),
      );
      return NativeEngineBrainService.of(makeBrainServiceInstance(resolved, store));
    }),
  );
}
