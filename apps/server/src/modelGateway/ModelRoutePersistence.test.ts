import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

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
  it("round-trips load/save through model-routes.json", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    saveModelRoutesFile(filePath, [localRoute]);

    const loaded = loadModelRoutesFile(filePath);
    expect(loaded.status).toBe("loaded");
    expect(loaded.routes).toEqual([localRoute]);

    const again = decodePersistedModelRoutes(NodeFS.readFileSync(filePath, "utf8"));
    expect(again).toEqual([localRoute]);
  });

  it("seeds provisional defaults once when the file is missing", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    expect(NodeFS.existsSync(filePath)).toBe(false);

    const first = loadModelRoutesFile(filePath);
    expect(first.status).toBe("seeded");
    expect(first.routes.map((route) => route.id)).toEqual(
      seedProvisionalModelRoutes().map((route) => route.id),
    );
    expect(NodeFS.existsSync(filePath)).toBe(true);

    const second = loadModelRoutesFile(filePath);
    expect(second.status).toBe("loaded");
    expect(second.routes).toEqual(first.routes);
  });

  it("fail-closed: corrupt file is reset and re-seeded", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    NodeFS.writeFileSync(filePath, "{not-json", "utf8");

    const loaded = loadModelRoutesFile(filePath);
    expect(loaded.status).toBe("reset_corrupt");
    expect(loaded.routes.map((route) => route.id)).toEqual(
      seedProvisionalModelRoutes().map((route) => route.id),
    );

    const onDisk = decodePersistedModelRoutes(NodeFS.readFileSync(filePath, "utf8"));
    expect(onDisk).toEqual(loaded.routes);
  });

  it("fail-closed: schema-invalid document is reset", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    NodeFS.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, routes: [{ id: "x", kind: "hosted_agent" }] }),
      "utf8",
    );

    const loaded = loadModelRoutesFile(filePath);
    expect(loaded.status).toBe("reset_corrupt");
    expect(decodePersistedModelRoutes(encodePersistedModelRoutes(loaded.routes))).toEqual(
      loaded.routes,
    );
  });

  it("persists registry mutations after bindRegistryPersistence", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    const registry = new ModelRouteRegistry();
    bindRegistryPersistence(registry, filePath);

    registry.upsert(localRoute);
    registry.remove(seedProvisionalModelRoutes()[0]!.id);

    const reloaded = new ModelRouteRegistry();
    bindRegistryPersistence(reloaded, filePath);
    expect(reloaded.get(localRoute.id)).toEqual(localRoute);
    expect(reloaded.get(seedProvisionalModelRoutes()[0]!.id)).toBeUndefined();
  });

  it("persists maxTokensPerSession and maxDurationMs; fills defaults when omitted", () => {
    const stateDir = makeScratchDir();
    const filePath = modelRoutesFilePath(stateDir);
    const custom: LocalOpenAiCompatibleRoute = {
      ...localRoute,
      id: "local:budgeted",
      maxTokensPerSession: 12_345,
      maxDurationMs: 67_890,
    };
    saveModelRoutesFile(filePath, [custom]);
    const loaded = loadModelRoutesFile(filePath);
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
    const legacy = loadModelRoutesFile(filePath);
    expect(legacy.status).toBe("loaded");
    expect(legacy.routes[0]).toMatchObject({
      id: "local:legacy",
      maxTokensPerSession: DEFAULT_MAX_TOKENS_PER_SESSION,
      maxDurationMs: DEFAULT_MAX_DURATION_MS,
      allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
      sessionToken: null,
    });
  });
});
