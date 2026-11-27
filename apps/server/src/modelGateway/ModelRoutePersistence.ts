/**
 * Z-11: persist founder-configured model routes under the Zain state dir.
 * Fail closed on corrupt config (reset + re-seed). Empty → seed provisional defaults once.
 */

import { ModelRouteAllowableDataClass, ModelRouteProbe } from "@thehalfmoon/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { decodeJsonResult, fromJsonStringPretty } from "@thehalfmoon/shared/schemaJson";

import { DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES } from "./LocalEndpointBinding.ts";
import { DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_TOKENS_PER_SESSION } from "./ModelRouteBudget.ts";
import {
  provisionalHostedRoute,
  provisionalLocalOpenAiCompatibleRoute,
  sharedModelRouteRegistry,
} from "./ModelRouteGate.ts";
import {
  ModelRouteRegistry,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
  type ModelRouteRecord,
} from "./ModelRouteRegistry.ts";

/** Filename under `ServerConfig.stateDir` (e.g. `<base>/userdata/model-routes.json`). */
export const MODEL_ROUTES_FILENAME = "model-routes.json";

export function modelRoutesFilePath(stateDir: string): string {
  const separator = stateDir.includes("\\") ? "\\" : "/";
  const trimmed = stateDir.replace(/[\\/]+$/, "");
  return trimmed.length === 0
    ? MODEL_ROUTES_FILENAME
    : `${trimmed}${separator}${MODEL_ROUTES_FILENAME}`;
}

/** Optional on disk so older model-routes.json without budgets still load. */
const RouteBudgetFields = {
  maxTokensPerSession: Schema.optionalKey(Schema.Number),
  maxDurationMs: Schema.optionalKey(Schema.Number),
};

const LocalOpenAiCompatibleRouteSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("local_openai_compatible"),
  label: Schema.String,
  baseUrl: Schema.String,
  processImage: Schema.NullOr(Schema.String),
  /** Optional on disk so older model-routes.json still load. */
  allowedProcessImageNames: Schema.optionalKey(Schema.Array(Schema.String)),
  sessionToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  data_classes_allowed: Schema.Array(ModelRouteAllowableDataClass),
  probe: ModelRouteProbe,
  ...RouteBudgetFields,
});

const HostedAgentRouteSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("hosted_agent"),
  label: Schema.String,
  driverKind: Schema.String,
  effectiveBaseUrl: Schema.NullOr(Schema.String),
  data_classes_allowed: Schema.Array(ModelRouteAllowableDataClass),
  probe: ModelRouteProbe,
  ...RouteBudgetFields,
});

export const PersistedModelRouteRecord = Schema.Union([
  LocalOpenAiCompatibleRouteSchema,
  HostedAgentRouteSchema,
]);
type PersistedModelRouteRecord = typeof PersistedModelRouteRecord.Type;

export const PersistedModelRoutesDocument = Schema.Struct({
  version: Schema.Literal(1),
  routes: Schema.Array(PersistedModelRouteRecord),
});
export type PersistedModelRoutesDocument = typeof PersistedModelRoutesDocument.Type;

const PersistedModelRoutesPrettyJson = fromJsonStringPretty(PersistedModelRoutesDocument);
const encodeDocumentJson = Schema.encodeSync(PersistedModelRoutesPrettyJson);
const decodeDocumentJson = decodeJsonResult(PersistedModelRoutesDocument);

export type ModelRoutesLoadStatus = "loaded" | "seeded" | "reset_corrupt";

export type ModelRoutesLoadResult = {
  readonly status: ModelRoutesLoadStatus;
  readonly routes: ReadonlyArray<ModelRouteRecord>;
  readonly filePath: string;
};

export type BoundModelRoutesResult = ModelRoutesLoadResult & {
  readonly flush: Effect.Effect<void>;
};

/** Fill missing budget fields so runtime always has concrete caps. */
export function withBudgetDefaults<
  T extends { readonly maxTokensPerSession?: number; readonly maxDurationMs?: number },
>(route: T): T & { readonly maxTokensPerSession: number; readonly maxDurationMs: number } {
  return {
    ...route,
    maxTokensPerSession: route.maxTokensPerSession ?? DEFAULT_MAX_TOKENS_PER_SESSION,
    maxDurationMs: route.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
  };
}

/** Fill missing local binding fields (older persisted routes). */
export function withLocalBindingDefaults(route: ModelRouteRecord): ModelRouteRecord;
export function withLocalBindingDefaults(route: PersistedModelRouteRecord): ModelRouteRecord;
export function withLocalBindingDefaults(
  route: ModelRouteRecord | PersistedModelRouteRecord,
): ModelRouteRecord {
  if (route.kind !== "local_openai_compatible") {
    return {
      ...route,
      maxTokensPerSession: route.maxTokensPerSession ?? DEFAULT_MAX_TOKENS_PER_SESSION,
      maxDurationMs: route.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
    } satisfies HostedAgentRoute;
  }
  return {
    id: route.id,
    kind: route.kind,
    label: route.label,
    baseUrl: route.baseUrl,
    processImage: route.processImage,
    allowedProcessImageNames: route.allowedProcessImageNames ?? [
      ...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES,
    ],
    sessionToken: route.sessionToken ?? null,
    data_classes_allowed: route.data_classes_allowed,
    probe: route.probe,
    maxTokensPerSession: route.maxTokensPerSession ?? DEFAULT_MAX_TOKENS_PER_SESSION,
    maxDurationMs: route.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
  } satisfies LocalOpenAiCompatibleRoute;
}

function withRouteDefaults(route: ModelRouteRecord | PersistedModelRouteRecord): ModelRouteRecord {
  return withLocalBindingDefaults(route);
}

/** Provisional defaults written once when the store is missing or empty. */
export function seedProvisionalModelRoutes(): ReadonlyArray<ModelRouteRecord> {
  return [provisionalLocalOpenAiCompatibleRoute(), provisionalHostedRoute("codex")];
}

export function encodePersistedModelRoutes(routes: ReadonlyArray<ModelRouteRecord>): string {
  const normalized = routes.map((route) => withRouteDefaults(route));
  const document: PersistedModelRoutesDocument = {
    version: 1,
    routes: normalized,
  };
  return `${encodeDocumentJson(document)}\n`;
}

/**
 * Schema-validate a document body. Returns null on any parse/schema failure (fail closed).
 */
export function decodePersistedModelRoutes(raw: string): ReadonlyArray<ModelRouteRecord> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const decoded = decodeDocumentJson(trimmed);
  if (Result.isFailure(decoded)) {
    return null;
  }
  return decoded.success.routes.map((route) => withRouteDefaults(route));
}

export const saveModelRoutesFile = Effect.fn("ModelRoutePersistence.saveModelRoutesFile")(
  function* (filePath: string, routes: ReadonlyArray<ModelRouteRecord>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.dirname(filePath);
    yield* fs.makeDirectory(directory, { recursive: true });
    const contents = encodePersistedModelRoutes(routes);
    const nowMs = yield* Clock.currentTimeMillis;
    const tempPath = `${filePath}.${process.pid}.${nowMs}.tmp`;
    yield* fs.writeFileString(tempPath, contents);
    yield* fs.rename(tempPath, filePath).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          yield* fs.copyFile(tempPath, filePath);
          yield* fs.remove(tempPath).pipe(Effect.ignore);
        }),
      ),
    );
  },
);

/**
 * Load routes from disk. Missing/empty → seed provisional defaults once.
 * Corrupt JSON/schema → fail closed: discard, re-seed, rewrite file.
 */
export const loadModelRoutesFile = Effect.fn("ModelRoutePersistence.loadModelRoutesFile")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      const routes = seedProvisionalModelRoutes();
      yield* saveModelRoutesFile(filePath, routes);
      return { status: "seeded", routes, filePath } satisfies ModelRoutesLoadResult;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) {
      const routes = seedProvisionalModelRoutes();
      yield* saveModelRoutesFile(filePath, routes);
      return { status: "reset_corrupt", routes, filePath } satisfies ModelRoutesLoadResult;
    }

    const decoded = decodePersistedModelRoutes(raw);
    if (decoded === null) {
      const routes = seedProvisionalModelRoutes();
      yield* saveModelRoutesFile(filePath, routes);
      return { status: "reset_corrupt", routes, filePath } satisfies ModelRoutesLoadResult;
    }

    if (decoded.length === 0) {
      const routes = seedProvisionalModelRoutes();
      yield* saveModelRoutesFile(filePath, routes);
      return { status: "seeded", routes, filePath } satisfies ModelRoutesLoadResult;
    }

    return { status: "loaded", routes: decoded, filePath } satisfies ModelRoutesLoadResult;
  },
);

/**
 * Hydrate a registry from disk and persist on subsequent mutations.
 * Does not fire onMutate during the initial replaceAll hydrate.
 */
export const bindRegistryPersistence = Effect.fn("ModelRoutePersistence.bindRegistryPersistence")(
  function* (registry: ModelRouteRegistry, filePath: string) {
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const runWithContext = Effect.runPromiseWith(context);
    registry.setOnMutate(null);
    const loaded = yield* loadModelRoutesFile(filePath);
    registry.replaceAll(loaded.routes);
    let pendingWrite: Promise<void> = Promise.resolve();
    registry.setOnMutate(() => {
      const snapshot = registry.list();
      pendingWrite = pendingWrite.then(() =>
        runWithContext(saveModelRoutesFile(filePath, snapshot).pipe(Effect.ignore)),
      );
    });
    return {
      ...loaded,
      flush: Effect.promise(() => pendingWrite),
    } satisfies BoundModelRoutesResult;
  },
);

/** Process-wide shared registry used by turn gate + Settings RPCs. */
export const hydrateSharedModelRouteRegistry = Effect.fn(
  "ModelRoutePersistence.hydrateSharedModelRouteRegistry",
)(function* (stateDir: string) {
  return yield* bindRegistryPersistence(sharedModelRouteRegistry, modelRoutesFilePath(stateDir));
});
