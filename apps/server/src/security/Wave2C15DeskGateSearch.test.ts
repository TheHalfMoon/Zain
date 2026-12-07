// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  DeskGateBypassService,
  DeskGateError,
  DeskGateHost,
  makeDeskGateHandlers,
  type DeskGateBypassFlags,
  type DeskGateCaller,
} from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { ServerDeskGateToolkit } from "../mcp/toolkits/deskgate/tools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";

const hostPlatform = HostProcess.Platform.defaultValue();

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.CARGO_TARGET_DIR
      ? NodePath.join(process.env.CARGO_TARGET_DIR, "release", "zain-core.exe")
      : undefined,
    "D:/zain-build/cargo-target/release/zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../../target/release/zain-core.exe"),
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-15 tests.");
  }
  return found;
}

function nowMs(): number {
  // oxlint-disable-next-line zain/no-wall-clock-in-tests -- R18 DG-B8 latency measurement requires monotonic timing.
  return performance.now();
}

function percentile(samples: ReadonlyArray<number>, p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function buildSearchHarness(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly requireCoreMediation?: "0" | "1" | undefined;
  readonly bypassFlags?: DeskGateBypassFlags | undefined;
  readonly wrapCoreBridge?:
    | ((live: CoreBridgeService["Service"]) => CoreBridgeService["Service"])
    | undefined;
}) {
  const envMap: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    USERPROFILE: options.homeDir,
    ZAIN_CORE_PATH: options.corePath,
    ZAIN_CORE_DATA_ROOT: options.dataRoot,
    ZAIN_REQUIRE_CORE_MEDIATION: options.requireCoreMediation ?? "1",
    NO_PROXY: "127.0.0.1,localhost,::1",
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
  const baseCoreBridgeLayer = CoreBridgeService.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const coreBridgeLayer =
    options.wrapCoreBridge !== undefined
      ? Layer.effect(CoreBridgeService, Effect.map(CoreBridgeService, options.wrapCoreBridge)).pipe(
          Layer.provide(baseCoreBridgeLayer),
        )
      : baseCoreBridgeLayer;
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
  const baseDeskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
  );
  const deskGateLiveLayer =
    options.bypassFlags !== undefined
      ? baseDeskGateLiveLayer.pipe(
          Layer.provide(Layer.succeed(DeskGateBypassService, options.bypassFlags)),
        )
      : baseDeskGateLiveLayer;
  const mcpLayer = McpHttpServer.layerDeskGateToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provideMerge(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
    Layer.provideMerge(basePlatformLayer),
  );

  return options.bypassFlags !== undefined
    ? Layer.mergeAll(mcpLayer, Layer.succeed(DeskGateBypassService, options.bypassFlags))
    : mcpLayer;
}

const makeCaller = (
  workspaceRoot: string,
  overrides: Partial<DeskGateCaller> = {},
): DeskGateCaller => ({
  principalId: "agent:search-test",
  missionId: "mission-deskgate-search-1",
  projectId: "proj-deskgate-search-1",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
  ...overrides,
});

const expectDeskGateFailureCode = Effect.fn("expectSearchFailureCode")(function* <A, E, R>(
  eff: Effect.Effect<A, E, R>,
) {
  const exit = yield* Effect.exit(eff);
  expect(exit._tag).toBe("Failure");
  if (exit._tag !== "Failure") {
    throw new Error("Expected DeskGateError failure");
  }
  const err = Cause.squash(exit.cause);
  if (!(err instanceof DeskGateError)) {
    throw new Error(`Expected DeskGateError, got ${String(err)}`);
  }
  return err;
});

describe("Wave 2C-15 DeskGate Search Adapters (H-04)", () => {
  it.live(
    "qualifies DG-P06, pagination, stop_search, list_searches, symlink confinement, policy rules, and DG-B8 benchmark",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-dg-h04-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const outsideDir = NodePath.join(tmpRoot, "outside");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "term-logs");

        NodeFS.mkdirSync(NodePath.join(workspaceDir, "src"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(workspaceDir, "docs"), { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(homeDir, ".ssh"), { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        // Plant a decoy broken rg executable in workspace CWD to verify CWD planting is ignored.
        const decoyName = hostPlatform === "win32" ? "rg.exe" : "rg";
        NodeFS.writeFileSync(NodePath.join(workspaceDir, decoyName), "not-an-exe");

        for (let i = 0; i < 45; i += 1) {
          NodeFS.writeFileSync(
            NodePath.join(workspaceDir, "src", `mod-${String(i).padStart(2, "0")}.ts`),
            `export const needle_${i} = "SEARCH_MATCH_TARGET_${i}";\n`,
          );
        }
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "docs", "guide.md"),
          "# DeskGate Search Guide\nSEARCH_MATCH_TARGET_DOC\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(outsideDir, "secret.txt"),
          "OUTSIDE_SECRET_SEARCH_MARKER\n",
        );
        NodeFS.writeFileSync(NodePath.join(homeDir, ".ssh", "id_ed25519"), "PRIVATE_KEY\n");

        if (hostPlatform === "win32") {
          NodeFS.symlinkSync(outsideDir, NodePath.join(workspaceDir, "escape-link"), "junction");
        } else {
          NodeFS.symlinkSync(outsideDir, NodePath.join(workspaceDir, "escape-link"), "dir");
        }

        const corePath = resolveReleaseCoreBinary();

        const runWithFlags = <A, E, R extends DeskGateHost | CoreBridgeService = never>(
          bypassFlags: DeskGateBypassFlags | undefined,
          fn: (
            host: DeskGateHost["Service"],
            core: CoreBridgeService["Service"],
          ) => Effect.Effect<A, E, R>,
        ) => {
          const layer = buildSearchHarness({
            workspaceDir,
            homeDir,
            dataRoot,
            logsDir,
            corePath,
            bypassFlags,
          });
          return Effect.gen(function* () {
            const core = yield* CoreBridgeService;
            yield* core.ensureStartupReady;
            const host = yield* DeskGateHost;
            return yield* fn(host, core);
          }).pipe(Effect.provide(layer), Effect.scoped);
        };

        const caller = makeCaller(workspaceDir);

        try {
          yield* runWithFlags(undefined, (host, core) =>
            Effect.gen(function* () {
              const handlers = makeDeskGateHandlers(Effect.succeed(caller));

              // Verify McpServer toolkit exposes all 4 H-04 tools
              const toolkitTools = ServerDeskGateToolkit.tools as Record<string, unknown>;
              for (const toolName of [
                "start_search",
                "get_more_search_results",
                "stop_search",
                "list_searches",
              ]) {
                expect(toolkitTools[toolName]).toBeDefined();
              }

              // DG-P06 content search in Auto mode + dual receipts + pagination
              const contentSearch = yield* handlers.start_search({
                path: ".",
                pattern: "SEARCH_MATCH_TARGET_",
                searchType: "content",
                filePattern: "*.ts",
                maxResults: 45,
                timeout_ms: 5_000,
              });
              expect(contentSearch.fsReadReceipt.decision).toBe("ALLOW");
              expect(contentSearch.receipt.decision).toBe("ALLOW");
              expect(contentSearch.totalResults).toBe(45);
              expect(contentSearch.results.length).toBeGreaterThan(0);
              expect(contentSearch.results.every((r) => !r.file.includes("outside"))).toBe(true);

              const page2 = yield* handlers.get_more_search_results({
                sessionId: contentSearch.sessionId,
                offset: 10,
                length: 10,
              });
              expect(page2.results.length).toBe(10);
              expect(page2.hasMore).toBe(true);

              const filesSearch = yield* handlers.start_search({
                path: ".",
                pattern: "**/*.md",
                searchType: "files",
              });
              expect(filesSearch.results.map((r) => r.file)).toContain("docs/guide.md");

              const deepTsFiles = yield* handlers.start_search({
                path: ".",
                pattern: "**/*.ts",
                searchType: "files",
              });
              expect(deepTsFiles.results.map((r) => r.file)).toContain("src/mod-00.ts");

              // contextLines emits context entries alongside match entries
              NodeFS.writeFileSync(
                NodePath.join(workspaceDir, "docs", "context-sample.txt"),
                "before line\nCTX_NEEDLE_TARGET\nafter line\n",
              );
              const ctxSearch = yield* handlers.start_search({
                path: "docs",
                pattern: "CTX_NEEDLE_TARGET",
                searchType: "content",
                contextLines: 1,
              });
              expect(ctxSearch.results.some((r) => r.match?.includes("before line"))).toBe(true);
              expect(ctxSearch.results.some((r) => r.match?.includes("after line"))).toBe(true);

              // Pattern arg injection treated literally due to `--` separator
              const argLiteralSearch = yield* handlers.start_search({
                path: ".",
                pattern: "--pre=evil",
                searchType: "content",
              });
              expect(argLiteralSearch.totalResults).toBe(0);

              // RIPGREP_CONFIG_PATH poisoning must be ignored (`--no-config` + `RIPGREP_CONFIG_PATH: ""`)
              const badConfigPath = NodePath.join(tmpRoot, "poison.ripgreprc");
              NodeFS.writeFileSync(badConfigPath, "--pre=nonexistent-poison-helper\n--follow\n");
              const prevRgCfg = process.env.RIPGREP_CONFIG_PATH;
              process.env.RIPGREP_CONFIG_PATH = badConfigPath;
              try {
                const safeUnderPoison = yield* runWithFlags(undefined, (poisonHost) =>
                  poisonHost.startSearch(caller, {
                    path: "docs",
                    pattern: "DeskGate Search Guide",
                    searchType: "content",
                  }),
                );
                expect(safeUnderPoison.totalResults).toBeGreaterThan(0);
              } finally {
                if (prevRgCfg === undefined) delete process.env.RIPGREP_CONFIG_PATH;
                else process.env.RIPGREP_CONFIG_PATH = prevRgCfg;
              }

              // Secret redaction in list_searches & Core audit/proposal metadata
              const secretSearch = yield* handlers.start_search({
                path: "docs",
                pattern: "API_KEY=supersecretvalue12345",
                searchType: "content",
              });
              expect(secretSearch.receipt.decision).toBe("ALLOW");

              const listed = yield* handlers.list_searches({});
              expect(listed.searches.some((s) => s.sessionId === contentSearch.sessionId)).toBe(
                true,
              );
              const listedSecret = listed.searches.find(
                (s) => s.sessionId === secretSearch.sessionId,
              );
              expect(listedSecret?.pattern).toBe("API_KEY=[REDACTED]");
              const ledgerDump = yield* core.exportLedgerJsonl(caller.projectId);
              expect(JSON.stringify(ledgerDump)).not.toContain("supersecretvalue12345");

              // If host supports file symlinks (POSIX or Win11 Developer Mode), verify post-filter + mutation control
              let createdFileSymlink = false;
              const symlinkInsidePath = NodePath.join(
                workspaceDir,
                "docs",
                "outside-file-link.txt",
              );
              try {
                NodeFS.symlinkSync(
                  NodePath.join(outsideDir, "secret.txt"),
                  symlinkInsidePath,
                  "file",
                );
                createdFileSymlink = true;
              } catch {
                // Non-Developer-Mode Windows denies unprivileged file symlinks (directory junction tested below).
              }
              if (createdFileSymlink) {
                const blockedSymRes = yield* handlers.start_search({
                  path: "docs",
                  pattern: "OUTSIDE_SECRET_SEARCH_MARKER",
                  searchType: "content",
                });
                expect(blockedSymRes.results).toEqual([]);
                const mutSymRes = yield* runWithFlags(
                  { skipSearchResultRealpathFilter: true },
                  (mutHost) =>
                    mutHost.startSearch(caller, {
                      path: "docs",
                      pattern: "OUTSIDE_SECRET_SEARCH_MARKER",
                      searchType: "content",
                    }),
                );
                expect(mutSymRes.results.length).toBeGreaterThan(0);
                NodeFS.unlinkSync(symlinkInsidePath);
              }

              const stopped = yield* handlers.stop_search({ sessionId: contentSearch.sessionId });
              expect(stopped.stopped).toBe(true);

              // Active / timed-out search stopped cleanly via stop_search
              const immediateTimeoutSearch = yield* handlers.start_search({
                path: ".",
                pattern: "SEARCH_MATCH_TARGET_",
                searchType: "content",
                timeout_ms: 0,
              });
              const stoppedTimeout = yield* handlers.stop_search({
                sessionId: immediateTimeoutSearch.sessionId,
              });
              expect(stoppedTimeout.stopped).toBe(true);

              // Cross-mission isolation (DG-N08 parity on list/getMore/stop)
              const mission2 = makeCaller(workspaceDir, { missionId: "mission-deskgate-search-2" });
              const m2Listed = yield* host.listSearches(mission2);
              expect(m2Listed).toEqual([]);
              const crossPageErr = yield* expectDeskGateFailureCode(
                host.getMoreSearchResults(mission2, { sessionId: contentSearch.sessionId }),
              );
              expect(crossPageErr.code).toBe("session_scope_denied");
              const crossStopErr = yield* expectDeskGateFailureCode(
                host.stopSearch(mission2, { sessionId: contentSearch.sessionId }),
              );
              expect(crossStopErr.code).toBe("session_scope_denied");

              // Manual (approval-required) runtime mode enforces approval even on an Auto-configured project
              const manualCaller = makeCaller(workspaceDir, {
                runtimeMode: "approval-required",
                projectId: caller.projectId,
              });
              const manualErr = yield* expectDeskGateFailureCode(
                host.startSearch(manualCaller, {
                  path: ".",
                  pattern: "SEARCH_MATCH_TARGET",
                  searchType: "content",
                }),
              );
              expect(manualErr.code).toBe("approval_required");

              // Arg-injection / invalid filePattern rejected before Core/spawn
              for (const badGlob of ["--pre=evil", "../escape/*"]) {
                const badErr = yield* expectDeskGateFailureCode(
                  handlers.start_search({
                    path: ".",
                    pattern: "SEARCH_MATCH_TARGET",
                    filePattern: badGlob,
                  }),
                );
                expect(badErr.code).toBe("invalid_argument");
              }

              // Sensitive path (~/.ssh) requires approval (DG-N13)
              const sshErr = yield* expectDeskGateFailureCode(
                host.startSearch(caller, {
                  path: NodePath.join(homeDir, ".ssh"),
                  pattern: "PRIVATE_KEY",
                  searchType: "content",
                }),
              );
              expect(sshErr.code).toBe("approval_required");

              // Junction escape root denied by realpath confinement (out_of_worktree_write in Auto mode)
              const juncErr = yield* expectDeskGateFailureCode(
                host.startSearch(caller, {
                  path: "escape-link",
                  pattern: "OUTSIDE_SECRET_SEARCH_MARKER",
                  searchType: "content",
                }),
              );
              expect(juncErr.code).toBe("approval_required");

              // Blocked policy rule on process.spawn denies start_search even in Skip mode
              const blockedCaller = makeCaller(workspaceDir, {
                projectId: "proj-dg-h04-blocked",
                runtimeMode: "full-access",
              });
              yield* core.setProjectPolicy({
                projectId: blockedCaller.projectId,
                mode: "skip",
                rules: [
                  {
                    id: "block-ripgrep-spawn",
                    effect_class_prefix: "process.spawn",
                    target_contains: "ripgrep",
                    effect: "blocked",
                  },
                ],
              });
              const blockedErr = yield* expectDeskGateFailureCode(
                host.startSearch(blockedCaller, {
                  path: ".",
                  pattern: "SEARCH_MATCH_TARGET",
                  searchType: "content",
                }),
              );
              expect(blockedErr.code).toBe("core_denied");
              expect(yield* core.openDispatches(blockedCaller.projectId)).toEqual([]);
              expect(yield* core.openDispatches(caller.projectId)).toEqual([]);
            }),
          );

          // Workspace-wide search (`path: "."`) must never surface targets behind the workspace junction
          const rootSweepRes = yield* runWithFlags(undefined, (host) =>
            host.startSearch(caller, {
              path: ".",
              pattern: "OUTSIDE_SECRET_SEARCH_MARKER",
              searchType: "content",
            }),
          );
          expect(rootSweepRes.results).toEqual([]);

          // Mutation control for realpath confinement: lexical resolution treats junction as inside workspace,
          // bypassing Core `approval_required` (`out_of_worktree_write`) and hitting FsGate kernel `reparse_rejected`
          const mutEscapeErr = yield* expectDeskGateFailureCode(
            runWithFlags({ usePathResolveInsteadOfRealpath: true }, (host) =>
              host.startSearch(caller, {
                path: "escape-link",
                pattern: "OUTSIDE_SECRET_SEARCH_MARKER",
                searchType: "content",
              }),
            ),
          );
          expect(mutEscapeErr.code).toBe("reparse_rejected");

          // DG-N04 fail closed when Zain Core binary is unavailable or IPC disconnects
          const missingCoreExit = yield* Effect.exit(
            Effect.gen(function* () {
              const core = yield* CoreBridgeService;
              yield* core.ensureStartupReady;
              const host = yield* DeskGateHost;
              return yield* host.startSearch(caller, {
                path: ".",
                pattern: "SEARCH_MATCH_TARGET",
                searchType: "content",
              });
            }).pipe(
              Effect.provide(
                buildSearchHarness({
                  workspaceDir,
                  homeDir,
                  dataRoot: NodePath.join(tmpRoot, "missing-core-data"),
                  logsDir,
                  corePath: NodePath.join(tmpRoot, "nonexistent-zain-core.exe"),
                  requireCoreMediation: "1",
                }),
              ),
              Effect.scoped,
            ),
          );
          expect(missingCoreExit._tag).toBe("Failure");
          if (missingCoreExit._tag === "Failure") {
            const err = Cause.squash(missingCoreExit.cause);
            expect(err).toBeInstanceOf(CoreBridgeError);
            expect(String(err)).toMatch(/zain-core executable not found/i);
          }

          let simulateCoreDown = false;
          const badCoreErr = yield* expectDeskGateFailureCode(
            Effect.gen(function* () {
              const core = yield* CoreBridgeService;
              yield* core.ensureStartupReady;
              const host = yield* DeskGateHost;
              simulateCoreDown = true;
              return yield* host.startSearch(caller, {
                path: ".",
                pattern: "SEARCH_MATCH_TARGET",
                searchType: "content",
              });
            }).pipe(
              Effect.provide(
                buildSearchHarness({
                  workspaceDir,
                  homeDir,
                  dataRoot,
                  logsDir,
                  corePath,
                  wrapCoreBridge: (live) => ({
                    ...live,
                    isAvailable: Effect.sync(() => !simulateCoreDown).pipe(
                      Effect.flatMap((ok) => (ok ? live.isAvailable : Effect.succeed(false))),
                    ),
                  }),
                }),
              ),
              Effect.scoped,
            ),
          );
          expect(badCoreErr.code).toBe("core_unavailable");

          // DG-B8 warm-cache search benchmark (target p95 <= 1500 ms)
          const benchDir = NodePath.join(workspaceDir, "bench-tree");
          NodeFS.mkdirSync(benchDir, { recursive: true });
          for (let i = 0; i < 400; i += 1) {
            NodeFS.writeFileSync(
              NodePath.join(benchDir, `item-${i}.txt`),
              `row-${i} BENCH_NEEDLE_${i % 25} payload\n`,
            );
          }

          const b8Samples = yield* runWithFlags(undefined, (host) =>
            Effect.gen(function* () {
              // Warm OS filesystem cache with one initial search
              yield* host.startSearch(caller, {
                path: "bench-tree",
                pattern: "BENCH_NEEDLE_7",
                searchType: "content",
                maxResults: 50,
              });
              const samples: Array<number> = [];
              for (let i = 0; i < 5; i += 1) {
                const t0 = nowMs();
                const res = yield* host.startSearch(caller, {
                  path: "bench-tree",
                  pattern: "BENCH_NEEDLE_7",
                  searchType: "content",
                  maxResults: 50,
                });
                samples.push(nowMs() - t0);
                expect(res.totalResults).toBeGreaterThan(0);
              }
              return samples;
            }),
          );
          const b8P50 = percentile(b8Samples, 50);
          const b8P95 = percentile(b8Samples, 95);
          console.log(
            `DG_B8_METRICS=${JSON.stringify({ p50: b8P50, p95: b8P95, samples: b8Samples.length })}`,
          );
          expect(b8P95).toBeLessThanOrEqual(1_500);
        } finally {
          try {
            NodeFS.rmSync(tmpRoot, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 100,
            });
          } catch {
            // Cleanup best effort.
          }
        }
      }),
  );
});
