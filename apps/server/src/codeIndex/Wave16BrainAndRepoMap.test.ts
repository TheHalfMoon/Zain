// @effect-diagnostics nodeBuiltinImport:off - End-to-end Wave 16A integration tests & benchmarks for Brain FTS5, PageRank Repo-Map, Impact Graph, and Engine Intelligence Tools.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type DeskGateCaller } from "@thehalfmoon/deskgate";
import {
  CodeIndexImpactResult,
  CodeIndexRepoMapResult,
  EnvironmentHttpApi,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as NativeEngineBrainHttp from "../nativeEngine/NativeEngineBrainHttp.ts";
import { NativeEngineBrainService } from "../nativeEngine/NativeEngineBrainService.ts";
import { retrieveEngineContext } from "../nativeEngine/NativeEngineContextSearch.ts";
import { NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as CodeIndexHttp from "./CodeIndexHttp.ts";
import { makeCodeIndexProcessExecutor } from "./CodeIndexProcessExecutor.ts";
import { createLocalCodeIndexService, layerFromOptions } from "./LocalCodeIndexService.ts";

const DEV_TOKEN = "wave16-brain-repomap-dev-token-long-enough";
const hostPlatform = HostProcess.Platform.defaultValue();

class Wave16AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeRepoMap = Schema.decodeUnknownSync(Schema.fromJsonString(CodeIndexRepoMapResult));
const decodeImpact = Schema.decodeUnknownSync(Schema.fromJsonString(CodeIndexImpactResult));
const decodePairing = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const found = candidates.find((c) => NodeFS.existsSync(c));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 16A tests.");
  }
  return found;
}

function resolveReleaseEngineBinary(): string {
  const candidates = [
    process.env.ZAIN_ENGINE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-engine.exe",
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const found = candidates.find((c) => NodeFS.existsSync(c));
  if (found === undefined) {
    throw new Error("Compiled release zain-engine.exe is required for Wave 16A tests.");
  }
  return found;
}

function writeWorkspaceFile(root: string, relPath: string, content: string): void {
  const full = NodePath.join(root, ...relPath.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

function withTempSandbox() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w16-"));
      const repoDir = NodePath.join(tmpRoot, "repo");
      const storageRoot = NodePath.join(tmpRoot, "code-index");
      const homeDir = NodePath.join(tmpRoot, "home");
      const dataRoot = NodePath.join(tmpRoot, "core-data");
      const logsDir = NodePath.join(tmpRoot, "term-logs");
      NodeFS.mkdirSync(repoDir, { recursive: true });
      NodeFS.mkdirSync(storageRoot, { recursive: true });
      NodeFS.mkdirSync(homeDir, { recursive: true });
      NodeFS.mkdirSync(dataRoot, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });
      return {
        tmpRoot,
        repoDir,
        storageRoot,
        homeDir,
        dataRoot,
        logsDir,
        brainDbPath: NodePath.join(tmpRoot, "brain.sqlite"),
      };
    }),
    ({ tmpRoot }) =>
      Effect.sync(() => {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }),
  );
}

function copyTreeFiltered(srcDir: string, dstDir: string): number {
  let count = 0;
  NodeFS.mkdirSync(dstDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = NodePath.join(srcDir, entry.name);
    const dstPath = NodePath.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === ".git") {
        continue;
      }
      count += copyTreeFiltered(srcPath, dstPath);
    } else if (entry.isFile()) {
      NodeFS.copyFileSync(srcPath, dstPath);
      count += 1;
    }
  }
  return count;
}

describe("Wave 16A Brain Service, Repo-Map PageRank & Impact Intelligence", () => {
  it.live(
    "enforces /api/brain/* scopes, tenant isolation, secret scrubbing, delete, and persistence across reopen",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* withTempSandbox();
          const realRepo = NodeFS.realpathSync(dirs.repoDir);

          const layerConfig = Layer.effect(
            ServerConfig.ServerConfig,
            Effect.gen(function* () {
              const cfg = yield* ServerConfig.ServerConfig;
              return {
                ...cfg,
                mode: "web",
                cwd: realRepo,
                devUrl: new URL("http://127.0.0.1:5173"),
                devAuthToken: Redacted.make(DEV_TOKEN),
              } satisfies ServerConfig.ServerConfig["Service"];
            }),
          ).pipe(Layer.provide(ServerConfig.layerTest(dirs.tmpRoot, { prefix: "zain-w16-cfg-" })));

          const layerAuth = EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(layerConfig),
            Layer.provide(NodeServices.layer),
          );

          const codeIndexLayer = layerFromOptions({
            storageRoot: dirs.storageRoot,
            defaultCwd: realRepo,
            enableWatcher: false,
            assertAllowedWorkspace: async (candidate) => candidate === realRepo,
          });
          const brainLayer = NativeEngineBrainService.layerAtPath(dirs.brainDbPath);

          const layerHttp = Layer.mergeAll(
            HttpApiBuilder.layer(Wave16AuthTestApi).pipe(
              Layer.provide(AuthHttp.layer),
              Layer.provide(AuthHttp.layerAuthenticatedAuth),
            ),
            CodeIndexHttp.layer,
            NativeEngineBrainHttp.layer,
          ).pipe(
            Layer.provideMerge(layerAuth),
            Layer.provideMerge(codeIndexLayer),
            Layer.provideMerge(brainLayer),
            Layer.provide(layerConfig),
            Layer.provideMerge(
              HttpPlatform.layer.pipe(
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
                Layer.provideMerge(Etag.layerWeak),
              ),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
          );

          const random = yield* SecureRandom.SecureRandom;
          const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
            get: () => Effect.succeedNone,
            set: () => Effect.void,
            create: () => Effect.void,
            getOrCreateRandom: () => Effect.die("Not used in Wave 16A HTTP tests."),
            remove: () => Effect.void,
          });
          const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
            Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
          );

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
            ({ handler }) =>
              Effect.tryPromise(async () => {
                const unauth = await handler(
                  new Request("http://127.0.0.1/api/brain/query", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJson({ projectId: "proj-a", query: "pagerank" }),
                  }),
                  requestContext,
                );
                expect(unauth.status).toBe(401);

                const pairingRes = await handler(
                  new Request("http://127.0.0.1/api/auth/pairing-token", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({ scopes: ["orchestration:read"] }),
                  }),
                  requestContext,
                );
                expect(pairingRes.status).toBe(200);
                const { credential } = decodePairing(await pairingRes.text());
                const sessRes = await handler(
                  new Request("http://127.0.0.1/api/auth/browser-session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJson({ credential }),
                  }),
                  requestContext,
                );
                expect(sessRes.status).toBe(200);
                const readCookie = sessRes.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";

                // Read-only session cannot record or delete Brain entries (403).
                const readRecord = await handler(
                  new Request("http://127.0.0.1/api/brain/record", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({
                      id: "mem-ro",
                      projectId: "proj-a",
                      category: "architecture",
                      trust: "verified",
                      content: "Read-only should fail",
                      tags: ["ro"],
                    }),
                  }),
                  requestContext,
                );
                expect(readRecord.status).toBe(403);

                // Whitespace-only content rejected with 400 by TrimmedNonEmptyString.
                const blankRecord = await handler(
                  new Request("http://127.0.0.1/api/brain/record", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({
                      id: "mem-blank",
                      projectId: "proj-a",
                      category: "architecture",
                      trust: "verified",
                      content: "   \t\n  ",
                      tags: [],
                    }),
                  }),
                  requestContext,
                );
                expect(blankRecord.status).toBe(400);

                // Operate token records secrets-scrubbed memories cleanly into isolated projects.
                const recA = await handler(
                  new Request("http://127.0.0.1/api/brain/record", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({
                      id: "mem-a1",
                      projectId: "proj-a",
                      category: "architecture",
                      trust: "verified",
                      content:
                        "PageRank router decision token sk-ant-secret1234567890abcdef and ghp_secret1234567890abcdef",
                      tags: ["pagerank", "router"],
                    }),
                  }),
                  requestContext,
                );
                expect(recA.status).toBe(200);
                expect(recA.headers.get("cache-control")).toBe("private, no-store");
                expect(recA.headers.get("x-content-type-options")).toBe("nosniff");

                const recB = await handler(
                  new Request("http://127.0.0.1/api/brain/record", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({
                      id: "mem-b1",
                      projectId: "proj-b",
                      category: "architecture",
                      trust: "verified",
                      content: "PageRank isolated project B entry",
                      tags: ["pagerank"],
                    }),
                  }),
                  requestContext,
                );
                expect(recB.status).toBe(200);

                const qA = await handler(
                  new Request("http://127.0.0.1/api/brain/query", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ projectId: "proj-a", query: "PageRank" }),
                  }),
                  requestContext,
                );
                expect(qA.status).toBe(200);
                const qAPayload = decodeJson(await qA.text()) as {
                  readonly hits: ReadonlyArray<{ readonly id: string; readonly content: string }>;
                };
                expect(qAPayload.hits.map((h) => h.id)).toEqual(["mem-a1"]);
                expect(qAPayload.hits[0]?.content).toContain("<redacted>");
                expect(qAPayload.hits[0]?.content).not.toContain("sk-ant-secret");
                expect(qAPayload.hits[0]?.content).not.toContain("ghp_secret");

                // Cross-tenant delete in proj-a cannot delete mem-b1 from proj-b.
                const crossDel = await handler(
                  new Request("http://127.0.0.1/api/brain/delete", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({ projectId: "proj-a", id: "mem-b1" }),
                  }),
                  requestContext,
                );
                expect(crossDel.status).toBe(200);
                expect(decodeJson(await crossDel.text())).toEqual({ deleted: false });

                const recentB = await handler(
                  new Request("http://127.0.0.1/api/brain/recent", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ projectId: "proj-b" }),
                  }),
                  requestContext,
                );
                expect(recentB.status).toBe(200);
                expect(
                  (decodeJson(await recentB.text()) as { hits: ReadonlyArray<{ id: string }> })
                    .hits,
                ).toHaveLength(1);

                // Also test Multi-Language Repo-Map + Impact HTTP endpoints on same router.
                writeWorkspaceFile(realRepo, ".zainignore", "secret-config.ts\n");
                writeWorkspaceFile(
                  realRepo,
                  "secret-config.ts",
                  "export const IGN_CANARY_TOKEN = 'NEVER_SURFACE_CANARY';\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "src/core.ts",
                  "export function coreDispatch(x: number): number { return x + 1; }\nexport class CoreHub {}\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "src/service.ts",
                  "import { coreDispatch, CoreHub } from './core';\nexport function runService(): number { const h = new CoreHub(); return h ? coreDispatch(1) : 0; }\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "src/leaf.ts",
                  "import { coreDispatch } from './core';\nimport { runService } from './service';\nexport function mainLeaf(): number { return coreDispatch(2) + runService(); }\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "crates/app/src/lib.rs",
                  "pub mod engine;\npub mod caller;\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "crates/app/src/engine.rs",
                  "pub struct EngineKernel;\npub fn boot_kernel() -> usize { 1 }\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "crates/app/src/caller.rs",
                  "use crate::engine::{EngineKernel, boot_kernel};\npub fn run_app() -> usize { let _k = EngineKernel; boot_kernel() }\n",
                );
                writeWorkspaceFile(realRepo, "pypkg/core.py", "def py_core():\n    return 42\n");
                writeWorkspaceFile(
                  realRepo,
                  "pypkg/runner.py",
                  "from pypkg.core import py_core\ndef main():\n    return py_core()\n",
                );
                // Multi-symbol ref edge regression (Go files without local import path resolution):
                writeWorkspaceFile(
                  realRepo,
                  "gopkg/defs.go",
                  "package gopkg\nfunc SymAlpha() int { return 1 }\nfunc SymBeta() int { return 2 }\n",
                );
                writeWorkspaceFile(
                  realRepo,
                  "gopkg/caller.go",
                  "package caller\nfunc UseBoth() int { return SymAlpha() + SymBeta() }\n",
                );

                const buildRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/build", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({ cwd: realRepo }),
                  }),
                  requestContext,
                );
                expect(buildRes.status).toBe(200);

                const mapRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/repo-map", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ cwd: realRepo, maxFiles: 20, maxChars: 6000 }),
                  }),
                  requestContext,
                );
                expect(mapRes.status).toBe(200);
                const repoMap = decodeRepoMap(await mapRes.text());
                expect(repoMap.totalEdges).toBeGreaterThanOrEqual(5);
                expect(repoMap.renderedMap).not.toContain("secret-config.ts");
                expect(repoMap.renderedMap).not.toContain("IGN_CANARY_TOKEN");
                // Hub file src/core.ts ranks above leaf callers.
                const coreIdx = repoMap.rankedFiles.findIndex(
                  (f) => f.relativePath === "src/core.ts",
                );
                const leafIdx = repoMap.rankedFiles.findIndex(
                  (f) => f.relativePath === "src/leaf.ts",
                );
                expect(coreIdx).toBeGreaterThanOrEqual(0);
                expect(leafIdx).toBeGreaterThan(coreIdx);

                // Impact on src/core.ts finds src/service.ts and src/leaf.ts cleanly.
                const impactTsRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/impact", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ cwd: realRepo, targetPath: "src/core.ts", maxDepth: 2 }),
                  }),
                  requestContext,
                );
                expect(impactTsRes.status).toBe(200);
                const tsImpact = decodeImpact(await impactTsRes.text());
                expect(tsImpact.impactedFiles.map((n) => n.relativePath)).toContain(
                  "src/service.ts",
                );
                expect(tsImpact.impactedFiles.map((n) => n.relativePath)).toContain("src/leaf.ts");

                // Impact by Rust symbol name finds caller.rs across crate:: import.
                const impactRsRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/impact", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ cwd: realRepo, symbolName: "EngineKernel", maxDepth: 2 }),
                  }),
                  requestContext,
                );
                expect(impactRsRes.status).toBe(200);
                const rsImpact = decodeImpact(await impactRsRes.text());
                expect(rsImpact.impactedFiles.map((n) => n.relativePath)).toContain(
                  "crates/app/src/caller.rs",
                );

                // Multi-symbol ref edge case-insensitive lookup finds Go caller even for second symbol.
                const impactGoBetaRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/impact", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ cwd: realRepo, symbolName: "symbeta", maxDepth: 2 }),
                  }),
                  requestContext,
                );
                expect(impactGoBetaRes.status).toBe(200);
                const goBetaImpact = decodeImpact(await impactGoBetaRes.text());
                expect(goBetaImpact.impactedFiles.map((n) => n.relativePath)).toContain(
                  "gopkg/caller.go",
                );

                // Incremental update removing import drops stale edge cleanly.
                writeWorkspaceFile(
                  realRepo,
                  "src/leaf.ts",
                  "export function mainLeaf(): number { return 99; }\n",
                );
                const updRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/update", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJson({ cwd: realRepo, relativePaths: ["src/leaf.ts"] }),
                  }),
                  requestContext,
                );
                expect(updRes.status).toBe(200);
                const afterImpactRes = await handler(
                  new Request("http://127.0.0.1/api/code-index/impact", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJson({ cwd: realRepo, targetPath: "src/service.ts", maxDepth: 1 }),
                  }),
                  requestContext,
                );
                const afterImpact = decodeImpact(await afterImpactRes.text());
                expect(afterImpact.impactedFiles.map((n) => n.relativePath)).not.toContain(
                  "src/leaf.ts",
                );
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );

          // Reopen Brain SQLite DB in a fresh scope to verify persistence.
          yield* Effect.gen(function* () {
            const reopened = yield* NativeEngineBrainService;
            const cnt = yield* reopened.countMemories("proj-a");
            expect(cnt).toBe(1);
          }).pipe(Effect.provide(NativeEngineBrainService.layerAtPath(dirs.brainDbPath)));
        }),
      ).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );

  it.live(
    "benchmarks real Zain TS+Rust workspace subtree and mediates Brain/RepoMap/Impact tools via Core",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* withTempSandbox();
          const realRepo = NodeFS.realpathSync(dirs.repoDir);

          // Copy real Zain packages/native-engine-client/src & crates/engine/zain-engine/src into temp sandbox.
          const tsSrc = NodePath.resolve(
            import.meta.dirname,
            "../../../../packages/native-engine-client/src",
          );
          const rustSrc = NodePath.resolve(
            import.meta.dirname,
            "../../../../crates/engine/zain-engine/src",
          );
          const copiedTs = copyTreeFiltered(
            tsSrc,
            NodePath.join(realRepo, "packages/native-engine-client/src"),
          );
          const copiedRs = copyTreeFiltered(
            rustSrc,
            NodePath.join(realRepo, "crates/engine/zain-engine/src"),
          );
          expect(copiedTs).toBeGreaterThanOrEqual(4);
          expect(copiedRs).toBeGreaterThanOrEqual(8);

          const service = createLocalCodeIndexService({
            storageRoot: dirs.storageRoot,
            defaultCwd: realRepo,
            enableWatcher: false,
            processExecutor: makeCodeIndexProcessExecutor(),
            assertAllowedWorkspace: async (candidate) => candidate === realRepo,
          });

          try {
            const built = yield* Effect.promise(() => service.buildIndex({ cwd: realRepo }));
            expect(built.indexedFileCount).toBeGreaterThanOrEqual(12);

            const repoMap = yield* Effect.promise(() =>
              service.getRepoMap({ cwd: realRepo, maxFiles: 15, maxChars: 12_000 }),
            );
            expect(repoMap.totalEdges).toBeGreaterThanOrEqual(8);
            expect(repoMap.elapsedMs).toBeLessThan(300);

            const impactRes = yield* Effect.promise(() =>
              service.analyzeImpact({
                cwd: realRepo,
                targetPath: "packages/native-engine-client/src/protocol.ts",
                maxDepth: 2,
              }),
            );
            expect(impactRes.impactedFiles.map((n) => n.relativePath)).toContain(
              "packages/native-engine-client/src/client.ts",
            );
            expect(impactRes.elapsedMs).toBeLessThan(300);

            const sqliteSizeBytes = NodeFS.readdirSync(dirs.storageRoot)
              .map((hashDir) => {
                let dirBytes = 0;
                for (const suffix of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
                  const p = NodePath.join(dirs.storageRoot, hashDir, suffix);
                  if (NodeFS.existsSync(p)) {
                    dirBytes += NodeFS.statSync(p).size;
                  }
                }
                return dirBytes;
              })
              .reduce((a, b) => a + b, 0);
            expect(sqliteSizeBytes).toBeGreaterThan(0);

            // Log real observed metrics to Vitest output for Wave 16A benchmark ledger.
            process.stdout.write(
              `WAVE16_REAL_SUBTREE_BENCHMARK ${encodeJson({
                filesIndexed: built.indexedFileCount,
                symbols: built.symbolCount,
                graphEdges: repoMap.totalEdges,
                buildMs: built.elapsedMs,
                repoMapMs: repoMap.elapsedMs,
                impactMs: impactRes.elapsedMs,
                sqliteBytes: sqliteSizeBytes,
                topRanked: repoMap.rankedFiles.slice(0, 5).map((r) => r.relativePath),
              })}\n`,
            );
          } finally {
            yield* Effect.promise(() => service.dispose());
          }

          // Now verify Core-mediated Brain & CodeIndex tools through NativeEngineService + ContextSearch.
          const envMap: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: dirs.homeDir,
            USERPROFILE: dirs.homeDir,
            ZAIN_CORE_PATH: resolveReleaseCoreBinary(),
            ZAIN_CORE_DATA_ROOT: dirs.dataRoot,
            ZAIN_ENGINE_PATH: resolveReleaseEngineBinary(),
            ZAIN_REQUIRE_CORE_MEDIATION: "1",
            ZAIN_CORE_ENFORCE: "0",
          };
          const basePlatform = Layer.mergeAll(
            NodeServices.layer,
            NodeServicesCrypto.layer,
            Layer.succeed(HostProcess.Platform, hostPlatform),
            Layer.succeed(HostProcess.Architecture, HostProcess.Architecture.defaultValue()),
            Layer.succeed(HostProcess.WorkingDirectory, realRepo),
            Layer.succeed(HostProcess.HomeDirectory, dirs.homeDir),
            Layer.succeed(HostProcess.Environment, envMap),
          );
          const processHostLayer = ProcessHost.layer.pipe(Layer.provideMerge(basePlatform));
          const coreBridgeLayer = CoreBridgeService.layer.pipe(
            Layer.provideMerge(processHostLayer),
            Layer.provideMerge(basePlatform),
          );
          const fsGateLayer = Layer.mergeAll(
            FsGate.layer.pipe(
              Layer.provideMerge(processHostLayer),
              Layer.provideMerge(basePlatform),
            ),
            Layer.succeed(FsGateTestQuotaService, {
              availableBytes: 50_000_000_000,
              totalBytes: 200_000_000_000,
            }),
          );
          const ptyLayer = NodePtyAdapter.layer.pipe(
            Layer.provideMerge(coreBridgeLayer),
            Layer.provideMerge(processHostLayer),
            Layer.provideMerge(basePlatform),
          );
          const terminalLayer = Layer.effect(
            TerminalManager.TerminalManager,
            Effect.gen(function* () {
              const ptyAdapter = yield* PtyAdapter.PtyAdapter;
              return yield* TerminalManager.makeWithOptions({
                logsDir: dirs.logsDir,
                ptyAdapter,
                processKillGraceMs: 50,
                registerTerminalProcesses: () => Effect.void,
                unregisterTerminal: () => Effect.void,
              });
            }),
          ).pipe(
            Layer.provideMerge(ptyLayer),
            Layer.provideMerge(ProcessRunner.layer.pipe(Layer.provide(basePlatform))),
            Layer.provideMerge(coreBridgeLayer),
            Layer.provideMerge(basePlatform),
          );
          const settingsLayer = ServerSettings.ServerSettingsService.layerTest();
          const deskGateLayer = DeskGateHostLive.layer.pipe(
            Layer.provideMerge(coreBridgeLayer),
            Layer.provideMerge(fsGateLayer),
            Layer.provideMerge(terminalLayer),
            Layer.provideMerge(settingsLayer),
            Layer.provideMerge(processHostLayer),
            Layer.provideMerge(basePlatform),
          );
          const codeIndexTestLayer = layerFromOptions({
            storageRoot: dirs.storageRoot,
            defaultCwd: realRepo,
            enableWatcher: false,
            assertAllowedWorkspace: async (candidate) => candidate === realRepo,
          });
          const brainTestLayer = NativeEngineBrainService.layerAtPath(dirs.brainDbPath);
          const engineLayer = NativeEngineService.layer.pipe(
            Layer.provideMerge(brainTestLayer),
            Layer.provideMerge(codeIndexTestLayer),
            Layer.provideMerge(deskGateLayer),
            Layer.provideMerge(coreBridgeLayer),
            Layer.provideMerge(processHostLayer),
            Layer.provideMerge(basePlatform),
          );

          const autoCaller: DeskGateCaller = {
            principalId: "native-engine:session:w16",
            missionId: "mission-w16",
            projectId: "proj-w16",
            workspaceRoot: realRepo,
            runtimeMode: "auto",
            clientKind: "agent-thread",
          };
          const approvalCaller: DeskGateCaller = {
            ...autoCaller,
            runtimeMode: "approval-required",
          };

          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            yield* coreBridge.ensureStartupReady;
            const engine = yield* NativeEngineService;
            const session = yield* engine.createSession({ workingDir: realRepo });

            // approval-required refuses brain_record without a Core grant.
            const deniedRecord = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: approvalCaller,
              callId: "w16-denied-rec",
              name: "brain_record",
              rawArgs: { id: "k0", category: "fact", content: "denied write" },
            });
            expect(deniedRecord.error).toContain("approval_required");

            // Forged non-empty Core grant string must also be rejected by Core in approval-required.
            const forgedRecord = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: approvalCaller,
              callId: "w16-forged-rec",
              name: "brain_record",
              auth: { approvalGrantId: "forged-grant-999" },
              rawArgs: { id: "k-forged", category: "fact", content: "forged write" },
            });
            expect(forgedRecord.error).toBeDefined();

            const savedRecord = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: autoCaller,
              callId: "w16-save-rec",
              name: "brain_record",
              rawArgs: {
                id: "k1",
                category: "architecture",
                content: "ZainEngineClient communicates with EngineState over NDJSON",
                tags: ["ipc", "zain"],
              },
            });
            expect(savedRecord.error).toBeUndefined();
            expect(savedRecord.receipt?.decision).toBe("ALLOW");
            expect(savedRecord.receipt?.grantId).toBeTruthy();
            expect(savedRecord.receipt?.dispatchId).toBeTruthy();

            const queryRes = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: autoCaller,
              callId: "w16-query",
              name: "brain_query",
              rawArgs: { query: "ZainEngineClient NDJSON" },
            });
            expect(queryRes.error).toBeUndefined();
            expect(queryRes.output).toContain("EngineState");

            const repoMapTool = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: autoCaller,
              callId: "w16-map",
              name: "repo_map",
              rawArgs: { max_files: 8, max_chars: 4000 },
            });
            expect(repoMapTool.error).toBeUndefined();
            expect(repoMapTool.output).toContain("zain-engine");

            const impactTool = yield* engine.mediateToolCall({
              sessionId: session.session_id,
              caller: autoCaller,
              callId: "w16-impact",
              name: "symbol_impact",
              rawArgs: { target_path: "packages/native-engine-client/src/protocol.ts" },
            });
            expect(impactTool.error).toBeUndefined();
            expect(impactTool.output).toContain("client.ts");

            const ctx = yield* retrieveEngineContext({
              sessionId: session.session_id,
              caller: autoCaller,
              query: "ZainEngineClient",
            });
            expect(ctx.memoryHits.map((m) => m.id)).toContain("k1");
            expect(ctx.repoMapFiles?.length ?? 0).toBeGreaterThan(0);
          }).pipe(Effect.provide(engineLayer));
        }),
      ),
  );
});
