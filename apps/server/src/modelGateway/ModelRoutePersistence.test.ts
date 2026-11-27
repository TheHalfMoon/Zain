import { it as effectIt } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  bindRegistryPersistence,
  decodePersistedModelRoutes,
  encodePersistedModelRoutes,
  loadModelRoutesFile,
  modelRoutesFilePath,
  saveModelRoutesFile,
  seedProvisionalModelRoutes,
} from "./ModelRoutePersistence.ts";
import { DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_TOKENS_PER_SESSION } from "./ModelRouteBudget.ts";
import { defaultBudgetFields, ModelRouteRegistry, unprobedResult } from "./ModelRouteRegistry.ts";
import type { LocalOpenAiCompatibleRoute } from "./ModelRouteRegistry.ts";

const scratchDirs: string[] = [];

function makeScratchDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-model-routes-"));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const localRoute: LocalOpenAiCompatibleRoute = {
  id: "local:custom",
  kind: "local_openai_compatible",
  label: "Custom local",
  baseUrl: "http://127.0.0.1:1234/v1",
  processImage: null,
  allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
  sessionToken: null,
  data_classes_allowed: ["public", "private-code"],
  probe: {
    ...unprobedResult("local"),
    tool_calls: "pass",
    latency_p50_ms: 42,
  },
  ...defaultBudgetFields(),
};

describe("Z-11 ModelRoutePersistence", () => {
  effectIt.effect("round-trips load/save through model-routes.json", () =>
    Effect.gen(function* () {
      const stateDir = makeScratchDir();
      const filePath = modelRoutesFilePath(stateDir);
      yield* saveModelRoutesFile(filePath, [localRoute]);

      const loaded = yield* loadModelRoutesFile(filePath);
      expect(loaded.status).toBe("loaded");
      expect(loaded.routes).toEqual([localRoute]);

      const again = decodePersistedModelRoutes(NodeFS.readFileSync(filePath, "utf8"));
      expect(again).toEqual([localRoute]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("seeds provisional defaults once when the file is missing", () =>
    Effect.gen(function* () {
      const stateDir = makeScratchDir();
      const filePath = modelRoutesFilePath(stateDir);
      expect(NodeFS.existsSync(filePath)).toBe(false);

      const first = yield* loadModelRoutesFile(filePath);
      expect(first.status).toBe("seeded");
      expect(first.routes.map((route) => route.id)).toEqual(
        seedProvisionalModelRoutes().map((route) => route.id),
      );
      expect(NodeFS.existsSync(filePath)).toBe(true);

      const second = yield* loadModelRoutesFile(filePath);
      expect(second.status).toBe("loaded");
      expect(second.routes).toEqual(first.routes);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("fail-closed: corrupt file is reset and re-seeded", () =>
    Effect.gen(function* () {
      const stateDir = makeScratchDir();
      const filePath = modelRoutesFilePath(stateDir);
      NodeFS.writeFileSync(filePath, "{not-json", "utf8");

      const loaded = yield* loadModelRoutesFile(filePath);
      expect(loaded.status).toBe("reset_corrupt");
      expect(loaded.routes.map((route) => route.id)).toEqual(
        seedProvisionalModelRoutes().map((route) => route.id),
      );

      const onDisk = decodePersistedModelRoutes(NodeFS.readFileSync(filePath, "utf8"));
      expect(onDisk).toEqual(loaded.routes);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("fail-closed: schema-invalid document is reset", () =>
    Effect.gen(function* () {
      const stateDir = makeScratchDir();
      const filePath = modelRoutesFilePath(stateDir);
      NodeFS.writeFileSync(
        filePath,
        JSON.stringify({ version: 1, routes: [{ id: "x", kind: "hosted_agent" }] }),
        "utf8",
      );

      const loaded = yield* loadModelRoutesFile(filePath);
      expect(loaded.status).toBe("reset_corrupt");
      expect(decodePersistedModelRoutes(encodePersistedModelRoutes(loaded.routes))).toEqual(
        loaded.routes,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("persists registry mutations after bindRegistryPersistence", () =>
    Effect.gen(function* () {
      const stateDir = makeScratchDir();
      const filePath = modelRoutesFilePath(stateDir);
      const registry = new ModelRouteRegistry();
      const bound = yield* bindRegistryPersistence(registry, filePath);

      registry.upsert(localRoute);
      registry.remove(seedProvisionalModelRoutes()[0]!.id);
      yield* bound.flush;

      const reloaded = new ModelRouteRegistry();
      yield* bindRegistryPersistence(reloaded, filePath);
      expect(reloaded.get(localRoute.id)).toEqual(localRoute);
      expect(reloaded.get(seedProvisionalModelRoutes()[0]!.id)).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "persists maxTokensPerSession and maxDurationMs; fills defaults when omitted",
    () =>
      Effect.gen(function* () {
        const stateDir = makeScratchDir();
        const filePath = modelRoutesFilePath(stateDir);
        const custom: LocalOpenAiCompatibleRoute = {
          ...localRoute,
          id: "local:budgeted",
          maxTokensPerSession: 12_345,
          maxDurationMs: 67_890,
        };
        yield* saveModelRoutesFile(filePath, [custom]);
        const loaded = yield* loadModelRoutesFile(filePath);
        expect(loaded.routes[0]).toMatchObject({
          id: "local:budgeted",
          maxTokensPerSession: 12_345,
          maxDurationMs: 67_890,
        });

        const withoutBudgets = {
          version: 1 as const,
          routes: [
            {
              id: "local:legacy",
              kind: "local_openai_compatible" as const,
              label: "Legacy",
              baseUrl: "http://127.0.0.1:1/v1",
              processImage: null,
              data_classes_allowed: ["public" as const],
              probe: unprobedResult("local"),
            },
          ],
        };
        NodeFS.writeFileSync(filePath, `${JSON.stringify(withoutBudgets, null, 2)}\n`, "utf8");
        const legacy = yield* loadModelRoutesFile(filePath);
        expect(legacy.status).toBe("loaded");
        expect(legacy.routes[0]).toMatchObject({
          id: "local:legacy",
          maxTokensPerSession: DEFAULT_MAX_TOKENS_PER_SESSION,
          maxDurationMs: DEFAULT_MAX_DURATION_MS,
          allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
          sessionToken: null,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
