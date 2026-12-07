// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type { DeskGateCaller } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import { NativeEngineBrainStore } from "../nativeEngine/NativeEngineBrainStore.ts";
import {
  compactSessionContext,
  retrieveEngineContext,
} from "../nativeEngine/NativeEngineContextSearch.ts";
import { NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";

const hostPlatform = HostProcess.Platform.defaultValue();

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave J-4 tests.");
  }
  return found;
}

function resolveReleaseEngineBinary(): string {
  const candidates = [
    process.env.ZAIN_ENGINE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-engine.exe",
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-engine.exe is required for Wave J-4 tests.");
  }
  return found;
}

function percentile(samples: ReadonlyArray<number>, p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function buildWaveJ4Harness(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly enginePath: string;
}) {
  const envMap: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    USERPROFILE: options.homeDir,
    ZAIN_CORE_PATH: options.corePath,
    ZAIN_CORE_DATA_ROOT: options.dataRoot,
    ZAIN_ENGINE_PATH: options.enginePath,
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
    ZAIN_CORE_ENFORCE: "0",
  };

  const basePlatformLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeServicesCrypto.layer,
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.Architecture, HostProcess.Architecture.defaultValue()),
    Layer.succeed(HostProcess.WorkingDirectory, options.workspaceDir),
    Layer.succeed(HostProcess.HomeDirectory, options.homeDir),
    Layer.succeed(HostProcess.Environment, envMap),
  );

  const processRunnerLayer = ProcessRunner.layer.pipe(Layer.provide(basePlatformLayer));
  const processHostLayer = ProcessHost.layer.pipe(Layer.provideMerge(basePlatformLayer));
  const coreBridgeLayer = CoreBridgeService.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const fsGateLayer = Layer.mergeAll(
    FsGate.layer.pipe(Layer.provideMerge(processHostLayer), Layer.provideMerge(basePlatformLayer)),
    Layer.succeed(FsGateTestQuotaService, {
      availableBytes: 50_000_000_000,
      totalBytes: 200_000_000_000,
    }),
  );
  const ptyAdapterLayer = NodePtyAdapter.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const terminalManagerLayer = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.gen(function* () {
      const ptyAdapter = yield* PtyAdapter.PtyAdapter;
      return yield* TerminalManager.makeWithOptions({
        logsDir: options.logsDir,
        ptyAdapter,
        processKillGraceMs: 50,
        registerTerminalProcesses: () => Effect.void,
        unregisterTerminal: () => Effect.void,
      });
    }),
  ).pipe(
    Layer.provideMerge(ptyAdapterLayer),
    Layer.provideMerge(processRunnerLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest();

  const deskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  const nativeEngineLayer = NativeEngineService.layer.pipe(
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  return Layer.mergeAll(nativeEngineLayer, coreBridgeLayer, deskGateLiveLayer);
}

const makeCaller = (workspaceRoot: string): DeskGateCaller => ({
  principalId: "native-engine:session:wave-j4",
  missionId: "mission-wave-j4",
  projectId: "proj-wave-j4",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
});

describe("Wave J-4 Compaction, Brain FTS5 Retrieval, and Core-Mediated Search", () => {
  it.live(
    "compacts 128k tokens in <25ms preserving anchors, queries 50k Brain FTS5 memories <10ms p95, and mediates H-04 search",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave-j4-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "logs");
        NodeFS.mkdirSync(NodePath.join(workspaceDir, "src/auth"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(workspaceDir, "src/ui"), { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "src/auth/TokenVerifier.ts"),
          "export function verifySessionToken(token: string): boolean { return token.length > 0; }\n",
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "src/ui/DashboardPanel.tsx"),
          "export const DashboardPanel = () => 'Zain';\n",
          "utf8",
        );

        const harness = buildWaveJ4Harness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath: resolveReleaseCoreBinary(),
          enginePath: resolveReleaseEngineBinary(),
        });

        const brainStore = NativeEngineBrainStore.open(NodePath.join(tmpRoot, "brain.sqlite"));

        try {
          yield* Effect.gen(function* () {
            const engine = yield* NativeEngineService;
            const coreBridge = yield* CoreBridgeService;
            const caller = makeCaller(workspaceDir);

            // Control 1: Compaction performance (< 25 ms at 128k tokens) + CoreEffect/PlanInvariant anchor preservation
            const session = yield* engine.createSession({ workingDir: workspaceDir });
            const capRes = yield* engine.setContextCap(session.session_id, 128_000);
            expect(capRes.effectiveBudget).toBe(128_000);

            yield* engine.sendTurn({
              caller,
              sessionId: session.session_id,
              content: "[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9",
            });
            yield* engine.sendTurn({
              caller,
              sessionId: session.session_id,
              content: "[PLAN_INVARIANT] core-mediation-required",
            });

            const turnPadding = "segment ".repeat(410); // ~3.28 KB/turn -> 168 turns > 550 KB (> 128k tokens)
            for (let i = 0; i < 168; i++) {
              yield* engine.sendTurn({
                caller,
                sessionId: session.session_id,
                content: `turn-${i} src/module_${i}.ts ${turnPadding}`,
              });
            }

            const compacted = yield* compactSessionContext({
              sessionId: session.session_id,
              keepRecent: 6,
            });
            expect(compacted.compacted).toBe(true);
            expect(compacted.tokensBefore).toBeGreaterThanOrEqual(120_000);
            expect(compacted.tokensAfter).toBeLessThan(compacted.tokensBefore * 0.5);
            expect(compacted.preservedAnchors).toBeGreaterThanOrEqual(2);
            expect(compacted.durationMs).toBeLessThan(25.0);

            const postHistory = yield* engine.getHistory(session.session_id);
            const firstContent = postHistory[0]?.content ?? "";
            expect(firstContent).toContain(
              "[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9",
            );
            expect(firstContent).toContain("[PLAN_INVARIANT] core-mediation-required");

            // Control 1b (IRP-1 P1): Add real tool turn + extra turns, then verify repeated compaction does not deadlock or nest headers.
            yield* engine.sendTurn({
              caller,
              sessionId: session.session_id,
              content: '/tool find_files {"path":".","pattern":""}',
            });
            for (let j = 0; j < 12; j++) {
              yield* engine.sendTurn({
                caller,
                sessionId: session.session_id,
                content: `repeat-turn-${j} ${turnPadding}`,
              });
            }
            const secondCompact = yield* engine.compactSession(session.session_id);
            expect(secondCompact.message).toContain("compacted");
            const secondHistory = yield* engine.getHistory(session.session_id);
            expect(secondHistory[0]?.content).toContain(
              "[CORE_EFFECT] dispatch_id=disp-j4-anchor fencing_epoch=9",
            );
            expect(
              secondHistory[0]?.content.match(/## Previous Conversation Summary/g)?.length ?? 0,
            ).toBe(1);

            // Control 2: Brain FTS5 50,000-memory retrieval (< 10 ms p95), tenant isolation, and secret redaction
            const topics = [
              "auth_oauth_verifier",
              "deskgate_confinement",
              "compaction_anchors",
              "swarm_scheduler_dag",
              "keyring_redaction",
              "ledger_fencing_epoch",
              "trigram_index_symbol",
              "worktree_patch_apply",
            ];
            const bulkEntries = [];
            for (let i = 0; i < 49_500; i++) {
              const topic = topics[i % topics.length]!;
              bulkEntries.push({
                id: `mem-${i}`,
                projectId: caller.projectId,
                category: i % 5 === 0 ? "preference" : "fact",
                trust: i % 3 === 0 ? "high" : "medium",
                content: `Zain architecture note ${i} about ${topic} and TokenVerifier module_${i % 250}`,
                tags: [topic, `batch_${i % 20}`],
              });
            }
            for (let i = 0; i < 500; i++) {
              bulkEntries.push({
                id: `other-mem-${i}`,
                projectId: "proj-isolated-other",
                category: "fact",
                trust: "medium",
                content: `Other tenant secret memory ${i} quantum_flux_other_only`,
                tags: ["isolated"],
              });
            }
            brainStore.upsertBatch(bulkEntries);

            // Secret canary (both content and source) must never persist raw in SQLite or FTS5.
            brainStore.upsert({
              id: "secret-canary-mem",
              projectId: caller.projectId,
              category: "fact",
              trust: "high",
              content: "Do not leak sk-ant-api03-secretcanary1234567890abcdef1234567890 in sqlite",
              source:
                "https://api.example.com?token=ghp_1234567890abcdefghij1234567890&source=secretcanary_src_001",
              tags: ["security"],
            });
            brainStore.link(caller.projectId, "mem-0", "secret-canary-mem", "relates_to", 1.0);
            expect(
              brainStore.rawCountMatchingSubstring(
                caller.projectId,
                "secretcanary1234567890abcdef",
              ),
            ).toBe(0);
            expect(
              brainStore.rawCountMatchingSubstring(caller.projectId, "ghp_1234567890abcdefghij"),
            ).toBe(0);
            expect(brainStore.count(caller.projectId)).toBe(49_501);

            // IRP-1 P0/P1: Cross-tenant upsert with colliding id must NOT overwrite Tenant A, and cross-tenant link must fail closed.
            brainStore.upsert({
              id: "mem-0",
              projectId: "proj-isolated-other",
              category: "fact",
              trust: "low",
              content: "Tenant B colliding mem-0 quantum_flux_other_only",
              tags: ["isolated"],
            });
            expect(
              brainStore.rawCountMatchingSubstring(caller.projectId, "quantum_flux_other_only"),
            ).toBe(0);
            expect(() =>
              brainStore.link(caller.projectId, "mem-0", "other-mem-0", "relates_to"),
            ).toThrowError(/cross-tenant|missing/i);

            // Tenant isolation check.
            const crossTenant = brainStore.search({
              projectId: caller.projectId,
              query: "quantum_flux_other_only",
              limit: 10,
            });
            expect(crossTenant.hits).toHaveLength(0);

            // Hostile FTS5 syntax fails safely with zero crash.
            const hostileFts = brainStore.search({
              projectId: caller.projectId,
              query: 'auth OR NOT ("broken:query*)',
              limit: 10,
            });
            expect(Array.isArray(hostileFts.hits)).toBe(true);

            // 50 FTS5 queries benchmark over 50,000+ rows.
            const ftsLatenciesMs: number[] = [];
            for (let i = 0; i < 50; i++) {
              const topic = topics[i % topics.length]!;
              const res = brainStore.search({
                projectId: caller.projectId,
                query: `${topic} module_${i % 250}`,
                limit: 10,
              });
              expect(res.hits.length).toBeGreaterThan(0);
              ftsLatenciesMs.push(res.elapsedMs);
            }
            const ftsP50Ms = percentile(ftsLatenciesMs, 50);
            const ftsP95Ms = percentile(ftsLatenciesMs, 95);
            expect(ftsP95Ms).toBeLessThan(10.0);

            // Control 3: H-04 Core-mediated search_text tool + outside-workspace refusal + fuzzy rerank + ledger verify
            const searchToolTurn = yield* engine.sendTurn({
              caller,
              sessionId: session.session_id,
              content: '/tool search_text {"path":".","pattern":"verifySessionToken"}',
            });
            expect(searchToolTurn.toolExecutions).toHaveLength(1);
            expect(searchToolTurn.toolExecutions[0]?.error).toBeUndefined();
            expect(searchToolTurn.toolExecutions[0]?.receipt?.decision).toBe("ALLOW");
            expect(searchToolTurn.toolExecutions[0]?.output).toContain("TokenVerifier.ts");

            const blockedSearchTurn = yield* engine.sendTurn({
              caller,
              sessionId: session.session_id,
              content: '/tool search_text {"path":"../../outside","pattern":"secret"}',
            });
            expect(blockedSearchTurn.toolExecutions).toHaveLength(1);
            expect(blockedSearchTurn.toolExecutions[0]?.error).toMatch(
              /outside_workspace|core_denied|approval_required/,
            );

            const ctxRes = yield* retrieveEngineContext({
              sessionId: session.session_id,
              caller,
              query: "TknVrfr",
              brainStore,
              codeIndex: {
                searchSymbols: ({ cwd, projectId }) => {
                  expect(cwd).toBe(workspaceDir);
                  expect(projectId).toBe(caller.projectId);
                  return Effect.succeed([
                    {
                      relPath: "../escape-ignored/Secret.ts",
                      name: "escapedSymbol",
                      line: 1,
                      signature: "export const escaped = true",
                    },
                    {
                      relPath: "src/auth/TokenVerifier.ts",
                      name: "verifySessionToken",
                      line: 1,
                      signature: "export function verifySessionToken(token: string): boolean",
                    },
                  ]);
                },
              },
              limit: 5,
            });
            expect(ctxRes.searchReceipt.decision).toBe("ALLOW");
            expect(ctxRes.codeHits[0]?.text).toContain("TokenVerifier.ts");
            expect(ctxRes.codeHits.some((h) => h.text.includes("escape-ignored"))).toBe(false);

            console.log(
              `WAVE_J4_BENCHMARKS: compaction_128k_ms=${compacted.durationMs.toFixed(2)} tokens_before=${compacted.tokensBefore} tokens_after=${compacted.tokensAfter} anchors=${compacted.preservedAnchors} brain_rows=50001 fts5_p50_ms=${ftsP50Ms.toFixed(3)} fts5_p95_ms=${ftsP95Ms.toFixed(3)}`,
            );

            const ledgerCheck = yield* coreBridge.verifyLedger;
            expect(ledgerCheck.valid).toBe(true);
          }).pipe(Effect.provide(harness));
        } finally {
          brainStore.close();
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
