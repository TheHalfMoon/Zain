/**
 * Z-11: persist founder-configured model routes under the Zain state dir.
 * Fail closed on corrupt config (reset + re-seed). Empty → seed provisional defaults once.
 */

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ModelRouteAllowableDataClass, ModelRouteProbe } from "@thehalfmoon/contracts";
import * as Schema from "effect/Schema";

import { DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES } from "./LocalEndpointBinding.ts";
import { DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_TOKENS_PER_SESSION } from "./ModelRouteBudget.ts";
import {
  provisionalHostedRoute,
  provisionalLocalOpenAiCompatibleRoute,
  sharedModelRouteRegistry,
} from "./ModelRouteGate.ts";
import {
  ModelRouteRegistry,
  type LocalOpenAiCompatibleRoute,
  type ModelRouteRecord,
} from "./ModelRouteRegistry.ts";

/** Filename under `ServerConfig.stateDir` (e.g. `<base>/userdata/model-routes.json`). */
export const MODEL_ROUTES_FILENAME = "model-routes.json";

export function modelRoutesFilePath(stateDir: string): string {
  return NodePath.join(stateDir, MODEL_ROUTES_FILENAME);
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

export const PersistedModelRoutesDocument = Schema.Struct({
  version: Schema.Literal(1),
  routes: Schema.Array(PersistedModelRouteRecord),
});
export type PersistedModelRoutesDocument = typeof PersistedModelRoutesDocument.Type;

const decodeDocument = Schema.decodeUnknownSync(PersistedModelRoutesDocument);

export type ModelRoutesLoadStatus = "loaded" | "seeded" | "reset_corrupt";

export type ModelRoutesLoadResult = {
  readonly status: ModelRoutesLoadStatus;
  readonly routes: ReadonlyArray<ModelRouteRecord>;
  readonly filePath: string;
};

/** Fill missing budget fields so runtime always has concrete caps. */
export function withBudgetDefaults<
  T extends { maxTokensPerSession?: number; maxDurationMs?: number },
>(route: T): T & { maxTokensPerSession: number; maxDurationMs: number } {
  return {
    ...route,
    maxTokensPerSession: route.maxTokensPerSession ?? DEFAULT_MAX_TOKENS_PER_SESSION,
    maxDurationMs: route.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
  };
}

/** Fill missing local binding fields (older persisted routes). */
export function withLocalBindingDefaults(route: ModelRouteRecord): ModelRouteRecord {
  if (route.kind !== "local_openai_compatible") return route;
  const local = route as LocalOpenAiCompatibleRoute & {
    allowedProcessImageNames?: ReadonlyArray<string>;
    sessionToken?: string | null;
  };
  return {
    ...local,
    allowedProcessImageNames: local.allowedProcessImageNames ?? [
      ...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES,
    ],
    sessionToken: local.sessionToken ?? null,
  };
}

function withRouteDefaults(route: ModelRouteRecord): ModelRouteRecord {
  return withLocalBindingDefaults(withBudgetDefaults(route));
}

/** Provisional defaults written once when the store is missing or empty. */
export function seedProvisionalModelRoutes(): ReadonlyArray<ModelRouteRecord> {
  return [provisionalLocalOpenAiCompatibleRoute(), provisionalHostedRoute("codex")];
}

export function encodePersistedModelRoutes(routes: ReadonlyArray<ModelRouteRecord>): string {
  const normalized = routes.map((route) => withRouteDefaults(route));
  const document: PersistedModelRoutesDocument = {
    version: 1,
    routes: [...normalized] as PersistedModelRoutesDocument["routes"],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Schema-validate a document body. Returns null on any parse/schema failure (fail closed).
 */
export function decodePersistedModelRoutes(raw: string): ReadonlyArray<ModelRouteRecord> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  try {
    const document = decodeDocument(parsed);
    return document.routes.map((route) =>
      withRouteDefaults(route as ModelRouteRecord),
    ) as ReadonlyArray<ModelRouteRecord>;
  } catch {
    return null;
  }
}

function writeModelRoutesFileSync(filePath: string, routes: ReadonlyArray<ModelRouteRecord>): void {
  const directory = NodePath.dirname(filePath);
  NodeFS.mkdirSync(directory, { recursive: true });
  const contents = encodePersistedModelRoutes(routes);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tempPath, contents, { encoding: "utf8" });
  try {
    NodeFS.renameSync(tempPath, filePath);
  } catch {
    NodeFS.copyFileSync(tempPath, filePath);
    NodeFS.unlinkSync(tempPath);
  }
}

export function saveModelRoutesFile(
  filePath: string,
  routes: ReadonlyArray<ModelRouteRecord>,
): void {
  writeModelRoutesFileSync(filePath, routes);
}

/**
 * Load routes from disk. Missing/empty → seed provisional defaults once.
 * Corrupt JSON/schema → fail closed: discard, re-seed, rewrite file.
 */
export function loadModelRoutesFile(filePath: string): ModelRoutesLoadResult {
  if (!NodeFS.existsSync(filePath)) {
    const routes = seedProvisionalModelRoutes();
    writeModelRoutesFileSync(filePath, routes);
    return { status: "seeded", routes, filePath };
  }

  let raw: string;
  try {
    raw = NodeFS.readFileSync(filePath, "utf8");
  } catch {
    const routes = seedProvisionalModelRoutes();
    writeModelRoutesFileSync(filePath, routes);
    return { status: "reset_corrupt", routes, filePath };
  }

  const decoded = decodePersistedModelRoutes(raw);
  if (decoded === null) {
    const routes = seedProvisionalModelRoutes();
    writeModelRoutesFileSync(filePath, routes);
    return { status: "reset_corrupt", routes, filePath };
  }

  if (decoded.length === 0) {
    const routes = seedProvisionalModelRoutes();
    writeModelRoutesFileSync(filePath, routes);
    return { status: "seeded", routes, filePath };
  }

  return { status: "loaded", routes: decoded, filePath };
}

/**
 * Hydrate a registry from disk and persist on subsequent mutations.
 * Does not fire onMutate during the initial replaceAll hydrate.
 */
export function bindRegistryPersistence(
  registry: ModelRouteRegistry,
  filePath: string,
): ModelRoutesLoadResult {
  registry.setOnMutate(null);
  const loaded = loadModelRoutesFile(filePath);
  registry.replaceAll(loaded.routes);
  registry.setOnMutate(() => {
    saveModelRoutesFile(filePath, registry.list());
  });
  return loaded;
}

/** Process-wide shared registry used by turn gate + Settings RPCs. */
export function hydrateSharedModelRouteRegistry(stateDir: string): ModelRoutesLoadResult {
  return bindRegistryPersistence(sharedModelRouteRegistry, modelRoutesFilePath(stateDir));
}
