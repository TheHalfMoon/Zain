// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  CheckpointScopeId,
  EnvironmentHttpApi,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { createLocalEditorCompletionService } from "../modelGateway/LocalEditorCompletionService.ts";
import { ModelRouteBudgetTracker } from "../modelGateway/ModelRouteBudget.ts";
import * as ModelRouteGate from "../modelGateway/ModelRouteGate.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
  type ModelRouteRecord,
} from "../modelGateway/ModelRouteRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStart from "../orchestration-v2/ProviderTurnStartService.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodeIndexHttp from "./CodeIndexHttp.ts";
import { CodeIndexError } from "./CodeIndexErrors.ts";
import { makeCodeIndexProcessExecutor } from "./CodeIndexProcessExecutor.ts";
import {
  createLocalCodeIndexService,
  layerFromOptions,
  type LocalCodeIndexOptions,
  type LocalCodeIndexServiceShape,
} from "./LocalCodeIndexService.ts";

const DEV_TOKEN = "wave2c10-code-index-dev-token-long-enough";

class CodeIndexAuthTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.auth,
) {}

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const tempDirs: Array<string> = [];
const servicesToDispose: Array<LocalCodeIndexServiceShape> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTrackedIndexService(options: LocalCodeIndexOptions): LocalCodeIndexServiceShape {
  const service = createLocalCodeIndexService(options);
  servicesToDispose.push(service);
  return service;
}

function writeWorkspaceFile(root: string, relativePosixPath: string, content: string): string {
  const fullPath = NodePath.join(root, ...relativePosixPath.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

async function initGitRepo(cwd: string): Promise<void> {
  const executor = makeCodeIndexProcessExecutor();
  const res = await executor.exec({
    command: "git",
    args: ["init", "-q"],
    cwd,
    timeoutMs: 10_000,
  });
  expect(res.exitCode).toBe(0);
}

function makeLocalOllamaRoute(): Extract<ModelRouteRecord, { kind: "local_openai_compatible" }> {
  return {
    id: "local:openai-compatible:default",
    kind: "local_openai_compatible",
    label: "Local Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    processImage: null,
    allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
    sessionToken: null,
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: { ...unprobedResult("local"), fim: "pass" },
    ...defaultBudgetFields(),
    maxTokensPerSession: 100_000,
  };
}

afterEach(async () => {
  while (servicesToDispose.length > 0) {
    const svc = servicesToDispose.pop();
    if (svc) {
      await svc.dispose().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Wave 2C-10: Z-28 Local-Only Code Index (ripgrep + tree-sitter)", () => {
  it("extracts symbols across all 6 required language families with accurate lines, containers, and signatures", async () => {
    const root = makeTempDir("zain-z28-langs-");
    const repoDir = NodePath.join(root, "repo");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    writeWorkspaceFile(
      repoDir,
      "src/service.ts",
      [
        "export interface UserRecord {",
        "  id: string;",
        "}",
        "export type UserId = string;",
        "export enum RoleKind {",
        "  Admin = 'admin',",
        "}",
        "export class UserDirectory {",
        "  findById(id: UserId): UserRecord | null {",
        "    return id ? { id } : null;",
        "  }",
        "}",
        "export function createDirectory(): UserDirectory {",
        "  return new UserDirectory();",
        "}",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "src/Widget.tsx",
      [
        "export function StatusBadge(props: { label: string }) {",
        "  return <span>{props.label}</span>;",
        "}",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "src/helpers.js",
      ["export function computeChecksum(payload) {", "  return payload.length;", "}"].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "py/worker.py",
      [
        "class QueueProcessor:",
        "    async def process_batch(self, items):",
        "        return len(items)",
        "",
        "def bootstrap_worker(name: str) -> QueueProcessor:",
        "    return QueueProcessor()",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "rs/engine.rs",
      [
        "pub trait Indexable {",
        "    fn token_count(&self) -> usize;",
        "}",
        "pub struct IndexChunk {",
        "    pub size: usize,",
        "}",
        "pub enum IndexPhase {",
        "    Ready,",
        "}",
        "impl Indexable for IndexChunk {",
        "    fn token_count(&self) -> usize {",
        "        self.size",
        "    }",
        "}",
        "pub fn allocate_chunk(size: usize) -> IndexChunk {",
        "    IndexChunk { size }",
        "}",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "go/router.go",
      [
        "package router",
        "",
        "type RouteHandler interface {",
        "    Handle()",
        "}",
        "",
        "type LocalRouter struct {",
        "    Name string",
        "}",
        "",
        "func (r *LocalRouter) Dispatch(path string) string {",
        "    return path",
        "}",
        "",
        "func NewLocalRouter(name string) *LocalRouter {",
        "    return &LocalRouter{Name: name}",
        "}",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoDir,
      "cs/Program.cs",
      [
        "namespace Zain.IndexDemo {",
        "    public interface IContextStore {",
        "        int Count();",
        "    }",
        "    public enum StoreState { Idle, Ready }",
        "    public struct ChunkSpan { public int Start; }",
        "    public class ContextStore : IContextStore {",
        "        public int Count() => 1;",
        "    }",
        "}",
      ].join("\n"),
    );

    const service = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoDir,
      enableWatcher: false,
    });

    const build = await service.buildIndex({ cwd: repoDir });
    expect(build.embeddingsStatus).toBe("deferred_adr_006");
    expect(build.indexedFileCount).toBe(7);
    expect(build.symbolCount).toBeGreaterThanOrEqual(16);

    const tsSymbols = await service.getFileSymbols({
      cwd: repoDir,
      relativePath: "src/service.ts",
    });
    expect(tsSymbols.language).toBe("typescript");
    expect(tsSymbols.symbols.map((s) => `${s.kind}:${s.name}:${s.containerName ?? ""}`)).toEqual(
      expect.arrayContaining([
        "interface:UserRecord:",
        "type:UserId:",
        "enum:RoleKind:",
        "class:UserDirectory:",
        "method:findById:UserDirectory",
        "function:createDirectory:",
      ]),
    );
    const findByIdSym = tsSymbols.symbols.find((s) => s.name === "findById");
    expect(findByIdSym?.startLine).toBe(9);
    expect(findByIdSym?.endLine).toBe(11);
    expect(findByIdSym?.signature).toContain("findById");

    const tsxSymbols = await service.getFileSymbols({
      cwd: repoDir,
      relativePath: "src/Widget.tsx",
    });
    expect(tsxSymbols.language).toBe("tsx");
    expect(tsxSymbols.symbols.some((s) => s.name === "StatusBadge" && s.kind === "function")).toBe(
      true,
    );

    const jsSymbols = await service.getFileSymbols({
      cwd: repoDir,
      relativePath: "src/helpers.js",
    });
    expect(jsSymbols.language).toBe("javascript");
    expect(
      jsSymbols.symbols.some((s) => s.name === "computeChecksum" && s.kind === "function"),
    ).toBe(true);

    const pySymbols = await service.getFileSymbols({ cwd: repoDir, relativePath: "py/worker.py" });
    expect(pySymbols.language).toBe("python");
    expect(pySymbols.symbols.some((s) => s.kind === "class" && s.name === "QueueProcessor")).toBe(
      true,
    );
    expect(
      pySymbols.symbols.some(
        (s) => s.name === "process_batch" && s.containerName === "QueueProcessor",
      ),
    ).toBe(true);
    expect(
      pySymbols.symbols.some((s) => s.name === "bootstrap_worker" && s.kind === "function"),
    ).toBe(true);

    const rsSymbols = await service.getFileSymbols({ cwd: repoDir, relativePath: "rs/engine.rs" });
    expect(rsSymbols.language).toBe("rust");
    expect(rsSymbols.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining([
        "trait:Indexable",
        "struct:IndexChunk",
        "enum:IndexPhase",
        "impl:IndexChunk",
        "function:allocate_chunk",
      ]),
    );

    const goSymbols = await service.getFileSymbols({ cwd: repoDir, relativePath: "go/router.go" });
    expect(goSymbols.language).toBe("go");
    expect(goSymbols.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining([
        "interface:RouteHandler",
        "struct:LocalRouter",
        "method:Dispatch",
        "function:NewLocalRouter",
      ]),
    );

    const csSymbols = await service.getFileSymbols({ cwd: repoDir, relativePath: "cs/Program.cs" });
    expect(csSymbols.language).toBe("csharp");
    expect(csSymbols.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining([
        "namespace:Zain.IndexDemo",
        "interface:IContextStore",
        "enum:StoreState",
        "struct:ChunkSpan",
        "class:ContextStore",
        "method:Count",
      ]),
    );

    const filteredRust = await service.searchSymbols({
      cwd: repoDir,
      query: "allocate",
      language: "rust",
    });
    expect(filteredRust.symbols.map((s) => s.name)).toEqual(["allocate_chunk"]);
  });

  it("supports ripgrep case-sensitivity, globs, regex, invalid-regex 400s, leading-dash queries, and limit truncation", async () => {
    const root = makeTempDir("zain-z28-rg-");
    const repoDir = NodePath.join(root, "repo");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    writeWorkspaceFile(
      repoDir,
      "src/alpha.ts",
      [
        "export const MixedCaseMarker = 'ZainMixedMarker';",
        "export const dashFlag = '--zain-dash-token';",
        "export function alphaMatchOne() { return 1; }",
        "export function alphaMatchTwo() { return 2; }",
      ].join("\n"),
    );
    writeWorkspaceFile(
      repoDir,
      "src/beta.ts",
      [
        "export const lowercaseMarker = 'zainmixedmarker';",
        "export function alphaMatchThree() { return 3; }",
      ].join("\n"),
    );
    writeWorkspaceFile(repoDir, "notes/readme.md", "MixedCaseMarker docs reference\n");

    const service = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoDir,
      enableWatcher: false,
    });
    await service.buildIndex({ cwd: repoDir });

    const sensitive = await service.searchText({
      cwd: repoDir,
      query: "ZainMixedMarker",
      caseSensitive: true,
    });
    expect(sensitive.matches).toHaveLength(1);
    expect(sensitive.matches[0]?.relativePath).toBe("src/alpha.ts");

    const insensitive = await service.searchText({
      cwd: repoDir,
      query: "zainmixedmarker",
      caseSensitive: false,
    });
    expect(insensitive.matches).toHaveLength(2);

    const globScoped = await service.searchText({
      cwd: repoDir,
      query: "MixedCaseMarker",
      pathGlob: "notes/**",
    });
    expect(globScoped.matches.map((m) => m.relativePath)).toEqual(["notes/readme.md"]);

    const regexSearch = await service.searchText({
      cwd: repoDir,
      query: "alphaMatch(One|Three)",
      useRegex: true,
    });
    expect(regexSearch.matches).toHaveLength(2);

    // Query starting with '-' must be passed after '-e' and never interpreted as a CLI flag.
    const dashSearch = await service.searchText({
      cwd: repoDir,
      query: "--zain-dash-token",
    });
    expect(dashSearch.matches).toHaveLength(1);
    expect(dashSearch.matches[0]?.lineText).toContain("--zain-dash-token");

    const truncatedSearch = await service.searchText({
      cwd: repoDir,
      query: "alphaMatch",
      limit: 2,
    });
    expect(truncatedSearch.matches).toHaveLength(2);
    expect(truncatedSearch.truncated).toBe(true);

    let capturedError: unknown = null;
    try {
      await service.searchText({
        cwd: repoDir,
        query: "[unclosed-regex",
        useRegex: true,
      });
    } catch (error) {
      capturedError = error;
    }
    expect(capturedError).toBeInstanceOf(CodeIndexError);
    expect((capturedError as CodeIndexError).code).toBe("INVALID_SEARCH_REGEX");
    expect((capturedError as CodeIndexError).httpStatus).toBe(400);
  });

  it("enforces ignore rules, symlink/UNC/workspace confinement, cross-project isolation, secret redaction, and passes both single-guard mutation controls", async () => {
    const root = makeTempDir("zain-z28-security-");
    const repoA = NodePath.join(root, "repo-a");
    const repoB = NodePath.join(root, "repo-b");
    const unregisteredRepo = NodePath.join(root, "unregistered");
    const outsideDir = NodePath.join(root, "outside-secret");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoA, { recursive: true });
    NodeFS.mkdirSync(repoB, { recursive: true });
    NodeFS.mkdirSync(unregisteredRepo, { recursive: true });
    NodeFS.mkdirSync(outsideDir, { recursive: true });
    await initGitRepo(repoA);
    await initGitRepo(repoB);
    await initGitRepo(unregisteredRepo);

    const externalTarget = writeWorkspaceFile(
      outsideDir,
      "escaped.ts",
      "export function externalEscapedSecret() { return 'OUTSIDE_SYMLINK_SECRET'; }\n",
    );
    try {
      NodeFS.symlinkSync(outsideDir, NodePath.join(repoA, "ext-link"), "junction");
    } catch {
      // Junction fallback unavailable on restricted environments; relative '..' and path checks still run below.
    }
    expect(NodeFS.existsSync(externalTarget)).toBe(true);

    writeWorkspaceFile(repoA, ".gitignore", "dist/\nignored-secret.ts\n");
    writeWorkspaceFile(repoA, ".zainignore", "internal/**\n*.secret.json\n");
    writeWorkspaceFile(repoA, ".env", "OPENAI_API_KEY=sk-proj-EnvSecret1234567890abcd\n");
    writeWorkspaceFile(repoA, ".env.local", "GITHUB_TOKEN=ghp_EnvLocalSecret1234567890abcd\n");
    writeWorkspaceFile(repoA, "id_rsa", "PRIVATE_KEY_CANARY\n");
    writeWorkspaceFile(repoA, "credentials.json", '{"secret":"CRED_JSON_CANARY"}\n');
    writeWorkspaceFile(
      repoA,
      "dist/bundle.ts",
      "export function distCanary() { return 'GITIGNORE_CANARY'; }\n",
    );
    writeWorkspaceFile(
      repoA,
      "ignored-secret.ts",
      "export function gitignoredCanary() { return 'GITIGNORE_FILE_CANARY'; }\n",
    );
    writeWorkspaceFile(
      repoA,
      "internal/vault.ts",
      "export function zainignoredCanary() { return 'ZAIN_IGNORED_MUTATION_CANARY'; }\n",
    );
    writeWorkspaceFile(repoA, "config.secret.json", '{"canary": "ZAIN_IGNORED_GLOB_CANARY"}\n');
    writeWorkspaceFile(
      repoA,
      "src/publicApi.ts",
      [
        "// Example token should still be redacted in outputs: sk-proj-InlineToken1234567890abcd",
        "// Secondary token: ghp_1234567890abcdefghij1234",
        "export function publicRepoASymbol() {",
        "  return 'REPO_A_VISIBLE';",
        "}",
      ].join("\n"),
    );

    writeWorkspaceFile(
      repoB,
      "src/onlyInB.ts",
      "export function isolatedRepoBSymbol() { return 'REPO_B_ONLY'; }\n",
    );
    writeWorkspaceFile(
      unregisteredRepo,
      "src/unregistered.ts",
      "export function unregisteredWorkspaceSymbol() { return 'UNREGISTERED_ALLOWED_BY_BYPASS'; }\n",
    );

    const realA = NodeFS.realpathSync(repoA);
    const realB = NodeFS.realpathSync(repoB);
    const allowedRoots = new Set([realA, realB]);

    const strictService = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoA,
      enableWatcher: false,
      assertAllowedWorkspace: async (candidate) => allowedRoots.has(candidate),
    });

    await strictService.buildIndex({ cwd: repoA });
    await strictService.buildIndex({ cwd: repoB });

    for (const forbiddenNeedle of [
      "OUTSIDE_SYMLINK_SECRET",
      "GITIGNORE_CANARY",
      "GITIGNORE_FILE_CANARY",
      "ZAIN_IGNORED_MUTATION_CANARY",
      "ZAIN_IGNORED_GLOB_CANARY",
      "PRIVATE_KEY_CANARY",
      "CRED_JSON_CANARY",
      "EnvSecret1234567890abcd",
    ]) {
      const textHits = await strictService.searchText({ cwd: repoA, query: forbiddenNeedle });
      expect(textHits.matches).toHaveLength(0);
    }

    for (const forbiddenSymbol of [
      "distCanary",
      "gitignoredCanary",
      "zainignoredCanary",
      "externalEscapedSecret",
    ]) {
      const symHits = await strictService.searchSymbols({ cwd: repoA, query: forbiddenSymbol });
      expect(symHits.symbols).toHaveLength(0);
    }

    await expect(
      strictService.getFileSymbols({ cwd: repoA, relativePath: "internal/vault.ts" }),
    ).resolves.toMatchObject({ language: null, symbols: [] });
    await expect(
      strictService.getFileSymbols({ cwd: repoA, relativePath: "../outside-secret/escaped.ts" }),
    ).rejects.toMatchObject({ code: "INVALID_RELATIVE_PATH", httpStatus: 400 });
    await expect(
      strictService.updatePaths({
        cwd: repoA,
        relativePaths: ["internal/vault.ts", ".env", "../outside-secret/escaped.ts"],
      }),
    ).resolves.toMatchObject({ updatedFileCount: 0 });

    // UNC / invalid / unregistered workspace boundaries fail closed with 403.
    await expect(strictService.getStatus("\\\\server\\share\\repo")).rejects.toMatchObject({
      code: "WORKSPACE_INVALID_PATH",
      httpStatus: 403,
    });
    await expect(strictService.buildIndex({ cwd: unregisteredRepo })).rejects.toMatchObject({
      code: "WORKSPACE_UNAUTHORIZED",
      httpStatus: 403,
    });

    // Cross-project isolation: Repo B symbols never appear when querying Repo A.
    const crossQueryA = await strictService.searchSymbols({
      cwd: repoA,
      query: "isolatedRepoBSymbol",
    });
    expect(crossQueryA.symbols).toHaveLength(0);
    const crossQueryB = await strictService.searchSymbols({
      cwd: repoB,
      query: "isolatedRepoBSymbol",
    });
    expect(crossQueryB.symbols.map((s) => s.name)).toEqual(["isolatedRepoBSymbol"]);

    // Inline secret redaction strips credential token prefixes before reaching callers or LLMs.
    const textRedacted = await strictService.searchText({ cwd: repoA, query: "Example token" });
    expect(textRedacted.matches).toHaveLength(1);
    expect(textRedacted.matches[0]?.lineText).toContain("<redacted>");
    expect(textRedacted.matches[0]?.lineText).not.toContain("InlineToken1234567890abcd");

    const ctxRedacted = await strictService.retrieveContext({
      cwd: repoA,
      query: "publicRepoASymbol",
      activeFilePath: "src/publicApi.ts",
    });
    expect(ctxRedacted.formattedPromptBlock).not.toContain("InlineToken1234567890abcd");
    expect(ctxRedacted.formattedPromptBlock).not.toContain("1234567890abcdefghij1234");
    expect(ctxRedacted.formattedPromptBlock).toContain("<redacted>");

    // Single-guard negative mutation control 1: disabling ignore guard exposes .zainignore canary.
    const ignoreBypassService = makeTrackedIndexService({
      storageRoot: NodePath.join(root, "storage-ignore-bypass"),
      defaultCwd: repoA,
      enableWatcher: false,
      assertAllowedWorkspace: async (candidate) => allowedRoots.has(candidate),
      bypassForTest: { disableIgnoreFilterGuard: true },
    });
    await ignoreBypassService.buildIndex({ cwd: repoA });
    const bypassedCanary = await ignoreBypassService.searchText({
      cwd: repoA,
      query: "ZAIN_IGNORED_MUTATION_CANARY",
    });
    expect(bypassedCanary.matches.length).toBeGreaterThanOrEqual(1);

    // Single-guard negative mutation control 2: disabling boundary guard allows unregistered cwd.
    const boundaryBypassService = makeTrackedIndexService({
      storageRoot: NodePath.join(root, "storage-boundary-bypass"),
      defaultCwd: repoA,
      enableWatcher: false,
      assertAllowedWorkspace: async (candidate) => allowedRoots.has(candidate),
      bypassForTest: { disableWorkspaceBoundaryGuard: true },
    });
    const unregisteredBuild = await boundaryBypassService.buildIndex({ cwd: unregisteredRepo });
    expect(unregisteredBuild.indexedFileCount).toBe(1);
    const unregisteredSymbols = await boundaryBypassService.searchSymbols({
      cwd: unregisteredRepo,
      query: "unregisteredWorkspaceSymbol",
    });
    expect(unregisteredSymbols.symbols.map((s) => s.name)).toEqual(["unregisteredWorkspaceSymbol"]);
  });

  it("performs deterministic live watcher updates (no sleep/polling) and explicit updatePaths additions, edits, and removals", async () => {
    const root = makeTempDir("zain-z28-watcher-");
    const repoDir = NodePath.join(root, "repo");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    writeWorkspaceFile(repoDir, ".zainignore", "ignored.ts\n");
    writeWorkspaceFile(
      repoDir,
      "src/watchTarget.ts",
      "export function originalWatchedFunction() { return 1; }\n",
    );
    writeWorkspaceFile(
      repoDir,
      "src/removeTarget.ts",
      "export function obsoleteRemovedFunction() { return 2; }\n",
    );

    const service = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoDir,
      enableWatcher: true,
    });
    await service.buildIndex({ cwd: repoDir });

    // Arm waiter before mutating filesystem so OS watch event resolves deterministically.
    const awaitWatcherFlush = await service.watchNextUpdate(repoDir);
    writeWorkspaceFile(
      repoDir,
      "src/watchTarget.ts",
      "export function updatedWatchedFunction() { return 42; }\n",
    );
    writeWorkspaceFile(
      repoDir,
      "src/addedTarget.ts",
      "export function addedWatchedFunction() { return 99; }\n",
    );
    writeWorkspaceFile(
      repoDir,
      "ignored.ts",
      "export function ignoredWatcherCanary() { return 0; }\n",
    );
    NodeFS.rmSync(NodePath.join(repoDir, "src", "removeTarget.ts"), { force: true });

    await awaitWatcherFlush();

    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "updatedWatchedFunction" })).symbols.map(
        (s) => s.name,
      ),
    ).toEqual(["updatedWatchedFunction"]);
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "originalWatchedFunction" })).symbols,
    ).toHaveLength(0);
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "addedWatchedFunction" })).symbols.map(
        (s) => s.name,
      ),
    ).toEqual(["addedWatchedFunction"]);
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "obsoleteRemovedFunction" })).symbols,
    ).toHaveLength(0);
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "ignoredWatcherCanary" })).symbols,
    ).toHaveLength(0);

    // Verify trigram-prefiltered text search reflects watcher edits and short-query / glob fallbacks.
    expect(
      (await service.searchText({ cwd: repoDir, query: "updatedWatchedFunction" })).matches.map(
        (m) => m.relativePath,
      ),
    ).toEqual(["src/watchTarget.ts"]);
    expect(
      (await service.searchText({ cwd: repoDir, query: "originalWatchedFunction" })).matches,
    ).toHaveLength(0);
    expect(
      (await service.searchText({ cwd: repoDir, query: "obsoleteRemovedFunction" })).matches,
    ).toHaveLength(0);
    expect(
      (await service.searchText({ cwd: repoDir, query: "42" })).matches.some(
        (m) => m.relativePath === "src/watchTarget.ts",
      ),
    ).toBe(true);
    expect(
      (
        await service.searchText({
          cwd: repoDir,
          query: "addedWatchedFunction",
          pathGlob: "src/**",
        })
      ).matches.map((m) => m.relativePath),
    ).toEqual(["src/addedTarget.ts"]);

    // Also verify explicit updatePaths call cleanly removes and re-indexes on demand.
    NodeFS.rmSync(NodePath.join(repoDir, "src", "addedTarget.ts"), { force: true });
    const explicitUpdate = await service.updatePaths({
      cwd: repoDir,
      relativePaths: ["src/addedTarget.ts"],
    });
    expect(explicitUpdate.removedFileCount).toBe(1);
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "addedWatchedFunction" })).symbols,
    ).toHaveLength(0);
    expect(
      (await service.searchText({ cwd: repoDir, query: "addedWatchedFunction" })).matches,
    ).toHaveLength(0);
  });

  it("enforces retrieveContext token budgets, wires into LocalEditorCompletionService inline edit and ProviderTurnStartService, and preserves ADR-006 deferral", async () => {
    const root = makeTempDir("zain-z28-context-");
    const repoDir = NodePath.join(root, "repo");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    writeWorkspaceFile(repoDir, ".zainignore", "secret-notes.ts\n");
    writeWorkspaceFile(
      repoDir,
      "secret-notes.ts",
      "export function ignoredInvoiceSecret() { return 'DO_NOT_LEAK_TO_PROMPT'; }\n",
    );
    writeWorkspaceFile(
      repoDir,
      "src/billing.ts",
      [
        "export interface InvoiceLine {",
        "  readonly cents: number;",
        "}",
        "export function calculateInvoiceTotal(lines: ReadonlyArray<InvoiceLine>): number {",
        "  return lines.reduce((sum, line) => sum + line.cents, 0);",
        "}",
        "export function formatInvoiceCurrency(cents: number): string {",
        "  return `$${(cents / 100).toFixed(2)}`;",
        "}",
      ].join("\n"),
    );
    writeWorkspaceFile(
      repoDir,
      "src/checkout.ts",
      [
        "import { calculateInvoiceTotal, type InvoiceLine } from './billing';",
        "export function finalizeCheckout(lines: ReadonlyArray<InvoiceLine>): number {",
        "  const subtotal = calculateInvoiceTotal(lines);",
        "  return subtotal;",
        "}",
      ].join("\n"),
    );

    const codeIndex = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoDir,
      enableWatcher: false,
    });
    await codeIndex.buildIndex({ cwd: repoDir });

    const ctx = await codeIndex.retrieveContext({
      cwd: repoDir,
      query: "calculateInvoiceTotal",
      activeFilePath: "src/checkout.ts",
      contextTokensBudget: 260,
      maxChunks: 2,
    });
    expect(ctx.embeddingsStatus).toBe("deferred_adr_006");
    expect(ctx.chunks.length).toBeLessThanOrEqual(2);
    expect(ctx.chunks.length).toBeGreaterThanOrEqual(1);
    expect(ctx.budgetTokensLimit).toBe(260);
    expect(ctx.budgetTokensUsed).toBeLessThanOrEqual(260);
    expect(ctx.formattedPromptBlock).toContain("calculateInvoiceTotal");
    expect(ctx.formattedPromptBlock).not.toContain("DO_NOT_LEAK_TO_PROMPT");

    // 1. Editor Inline Edit wiring: LocalEditorCompletionService passes retrieved code index symbols in prompt.
    let capturedInlinePrompt = "";
    const editorService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([makeLocalOllamaRoute()]),
      budgetTracker: new ModelRouteBudgetTracker(),
      codeIndexService: codeIndex,
      defaultCwd: repoDir,
      assertAllowedWorkspace: async () => true,
      resolveLocalListeningProcess: async () => ({
        pid: 4242,
        imagePath: "C:\\Program Files\\Ollama\\ollama.exe",
      }),
      fetch: async (urlInput, init) => {
        const url = typeof urlInput === "string" ? urlInput : String(urlInput);
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:1.5b" }] }), {
            status: 200,
          });
        }
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: ReadonlyArray<{ role?: string; content?: string }>;
        };
        capturedInlinePrompt = payload.messages?.[1]?.content ?? "";
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "return subtotal + 100;" } }],
            usage: { total_tokens: 15 },
          }),
          { status: 200 },
        );
      },
    });

    const editRes = await editorService.runInlineEdit({
      cwd: repoDir,
      relativePath: "src/checkout.ts",
      languageId: "typescript",
      prefix: "export function finalizeCheckout(lines: ReadonlyArray<InvoiceLine>): number {\n  ",
      selection: "const subtotal = calculateInvoiceTotal(lines);\n  return subtotal;",
      suffix: "\n}",
      instruction: "Add calculateInvoiceTotal tax fee",
    });
    expect(editRes.replacement).toBe("return subtotal + 100;");
    expect(capturedInlinePrompt).toContain("Related workspace symbols:");
    expect(capturedInlinePrompt).toContain("calculateInvoiceTotal");
    expect(capturedInlinePrompt).not.toContain("DO_NOT_LEAK_TO_PROMPT");

    // 2. Agent Prompt wiring: ProviderTurnStartService injects LocalCodeIndexService context into turn start.
    const now = DateTime.makeUnsafe("2026-12-04T12:00:00Z");
    const runTurnStartHarness = async (indexedCwd: string, withCodeIndex: boolean) => {
      const threadId = ThreadId.make("z28-turn-thread");
      const runId = RunId.make("z28-turn-run");
      const rootNodeId = NodeId.make("z28-turn-node");
      const attemptId = RunAttemptId.make("z28-turn-attempt");
      const providerThreadId = ProviderThreadId.make("z28-provider-thread");
      const providerSessionId = ProviderSessionId.make("z28-provider-session");
      const providerInstanceId = ProviderInstanceId.make("codex-personal");
      const checkpointScopeId = CheckpointScopeId.make("z28-turn-scope");
      const messageId = MessageId.make("z28-turn-message");
      let deliveredMessageText = "";

      const run: OrchestrationV2ThreadProjection["runs"][number] = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      let projection: OrchestrationV2ThreadProjection = {
        thread: {
          id: threadId,
          activeProviderThreadId: providerThreadId,
          projectId: ProjectId.make("z28-project"),
          branch: null,
          worktreePath: indexedCwd,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        } as OrchestrationV2ThreadProjection["thread"],
        runs: [run],
        attempts: [
          {
            id: attemptId,
            runId,
            rootNodeId,
            attemptOrdinal: 1,
            providerInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
        ],
        nodes: [
          {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "pending",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId,
            startedAt: null,
            completedAt: null,
          },
        ],
        providerThreads: [providerThread],
        messages: [
          {
            id: messageId,
            threadId,
            runId,
            nodeId: rootNodeId,
            role: "user",
            text: "Explain calculateInvoiceTotal in billing",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        ],
        checkpointScopes: [
          {
            id: checkpointScopeId,
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: indexedCwd,
            createdAt: now,
          },
        ],
        providerSessions: [],
        providerTurns: [],
        contextHandoffs: [],
        contextTransfers: [],
        turnItems: [],
        visibleTurnItems: [],
        runtimeRequests: [],
        subagents: [],
        plans: [],
        checkpoints: [],
        updatedAt: now,
      };

      const startTurn = vi.fn((turnInput: { readonly message: { readonly text: string } }) => {
        deliveredMessageText = turnInput.message.text;
        return Effect.void;
      });
      const turnLayer = ProviderTurnStart.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
            Layer.mock(EventSink.EventSinkV2)({
              writeIfRunCurrent: ({ events: incoming, activeAttemptId, expectedStatus }) =>
                Effect.sync(() => {
                  const current = projection.runs.find((candidate) => candidate.id === runId);
                  const committed =
                    current !== undefined &&
                    current.activeAttemptId === activeAttemptId &&
                    current.status === expectedStatus;
                  if (committed) {
                    for (const event of incoming) {
                      projection = ProjectionStore.applyToProjection(projection, event);
                    }
                  }
                  return { committed, storedEvents: [] };
                }),
              write: ({ events: incoming }) =>
                Effect.sync(() => {
                  for (const event of incoming) {
                    projection = ProjectionStore.applyToProjection(projection, event);
                  }
                  return [];
                }),
            }),
            IdAllocator.layer,
            Layer.mergeAll(
              Path.layer,
              Layer.mock(ServerConfig.ServerConfig)({
                worktreesDir: "/tmp/z28-worktrees",
              } as ServerConfig.ServerConfig["Service"]),
              ServerSettings.layerTest(),
            ),
            FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
            Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["main"]),
              createWorktree: () => Effect.succeed({} as never),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome({ workspaceRoot: indexedCwd } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () => Effect.succeed(projection),
              getTurnStartContext: () =>
                Effect.succeed({
                  ...projection,
                  hasConversation: false,
                }),
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  ...projection,
                  hasConversation: false,
                }),
              getTurnStartHistory: () => Effect.succeed([]),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  driver: ProviderDriverKind.make("codex"),
                  providerSession: {
                    id: providerSessionId,
                    driver: ProviderDriverKind.make("codex"),
                    providerInstanceId,
                    status: "ready",
                    cwd: indexedCwd,
                    model: null,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  ensureThread: () => Effect.succeed(providerThread),
                  resumeThread: () => Effect.succeed(providerThread),
                  startTurn,
                } as never),
              get: () => Effect.succeed(Option.none()),
            }),
            Layer.mock(ProviderAuthService.ProviderAuthService)({
              tryHandlePromptCommand: () => Effect.succeed(false),
            }),
            Layer.mock(RunExecutionService.RunExecutionServiceV2)({
              startRootRun: (runInput) =>
                runInput.session.startTurn({
                  threadId,
                  runId,
                  message: projection.messages[0]!,
                  modelSelection: run.modelSelection,
                } as never),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () =>
                Effect.succeed({
                  cwd: indexedCwd,
                  runtimeMode: "full-access",
                } as never),
            }),
            ModelRouteGate.layer,
            ...(withCodeIndex
              ? [layerFromOptions({ storageRoot, defaultCwd: indexedCwd, enableWatcher: false })]
              : []),
          ),
        ),
      );

      await Effect.gen(function* () {
        const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        yield* turnStart.start({ threadId, runId });
      }).pipe(Effect.provide(turnLayer), Effect.runPromise);

      return deliveredMessageText;
    };

    const indexedPrompt = await runTurnStartHarness(repoDir, true);
    expect(indexedPrompt).toContain("calculateInvoiceTotal");
    expect(indexedPrompt).toContain("Explain calculateInvoiceTotal in billing");
    expect(indexedPrompt).not.toContain("DO_NOT_LEAK_TO_PROMPT");

    const unindexedRepo = makeTempDir("zain-z28-unindexed-turn-");
    await initGitRepo(unindexedRepo);
    const plainPrompt = await runTurnStartHarness(unindexedRepo, true);
    expect(plainPrompt).toBe("Explain calculateInvoiceTotal in billing");
  });

  it.effect(
    "enforces auth scopes, 400/403 error mapping, no-store headers, and X-Zain-Embeddings-Status across all /api/code-index/* HTTP routes",
    () =>
      Effect.gen(function* () {
        const tmpRoot = makeTempDir("zain-z28-http-");
        const repoDir = NodePath.join(tmpRoot, "repo");
        const unregisteredDir = NodePath.join(tmpRoot, "unregistered");
        const storageRoot = NodePath.join(tmpRoot, "storage");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.mkdirSync(unregisteredDir, { recursive: true });
        yield* Effect.promise(() => initGitRepo(repoDir));
        yield* Effect.promise(() => initGitRepo(unregisteredDir));
        writeWorkspaceFile(
          repoDir,
          "src/httpDemo.ts",
          "export function routeIndexedHelper(): number { return 7; }\n",
        );

        const realRepo = NodeFS.realpathSync(repoDir);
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
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-z28-cfg-" })));

        const layerAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
          Layer.provide(NodeServices.layer),
        );

        const codeIndexLayer = layerFromOptions({
          storageRoot,
          defaultCwd: realRepo,
          enableWatcher: false,
          assertAllowedWorkspace: async (candidate) => candidate === realRepo,
        });

        const layerHttp = Layer.mergeAll(
          HttpApiBuilder.layer(CodeIndexAuthTestApi).pipe(
            Layer.provide(AuthHttp.layer),
            Layer.provide(AuthHttp.layerAuthenticatedAuth),
          ),
          CodeIndexHttp.layer,
        ).pipe(
          Layer.provideMerge(layerAuth),
          Layer.provideMerge(codeIndexLayer),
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
          getOrCreateRandom: () => Effect.die("Not used in HTTP code index tests."),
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
                new Request("http://127.0.0.1/api/code-index/status"),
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
                  body: encodeJsonRecord({ scopes: ["orchestration:read"] }),
                }),
                requestContext,
              );
              expect(pairingRes.status).toBe(200);
              const { credential } = decodePairingCredential(await pairingRes.text());

              const sessRes = await handler(
                new Request("http://127.0.0.1/api/auth/browser-session", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: encodeJsonRecord({ credential }),
                }),
                requestContext,
              );
              expect(sessRes.status).toBe(200);
              const readCookie = sessRes.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";

              // Read-only cookie gets 403 on write operations (/build and /update).
              const readBuildRes = await handler(
                new Request("http://127.0.0.1/api/code-index/build", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo }),
                }),
                requestContext,
              );
              expect(readBuildRes.status).toBe(403);

              const readUpdateRes = await handler(
                new Request("http://127.0.0.1/api/code-index/update", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo, relativePaths: ["src/httpDemo.ts"] }),
                }),
                requestContext,
              );
              expect(readUpdateRes.status).toBe(403);

              // Operate token succeeds across all 7 endpoints with security + ADR-006 headers.
              const buildRes = await handler(
                new Request("http://127.0.0.1/api/code-index/build", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${DEV_TOKEN}`,
                  },
                  body: encodeJsonRecord({ cwd: realRepo }),
                }),
                requestContext,
              );
              expect(buildRes.status).toBe(200);
              expect(buildRes.headers.get("cache-control")).toBe("private, no-store");
              expect(buildRes.headers.get("x-content-type-options")).toBe("nosniff");
              expect(buildRes.headers.get("x-zain-embeddings-status")).toBe("deferred_adr_006");

              const statusRes = await handler(
                new Request(
                  `http://127.0.0.1/api/code-index/status?cwd=${encodeURIComponent(realRepo)}`,
                  { headers: { cookie: readCookie } },
                ),
                requestContext,
              );
              expect(statusRes.status).toBe(200);
              expect(statusRes.headers.get("cache-control")).toBe("private, no-store");
              expect(statusRes.headers.get("x-zain-embeddings-status")).toBe("deferred_adr_006");
              expect(JSON.parse(await statusRes.text())).toMatchObject({
                indexed: true,
                embeddingsStatus: "deferred_adr_006",
              });

              const updateRes = await handler(
                new Request("http://127.0.0.1/api/code-index/update", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${DEV_TOKEN}`,
                  },
                  body: encodeJsonRecord({ cwd: realRepo, relativePaths: ["src/httpDemo.ts"] }),
                }),
                requestContext,
              );
              expect(updateRes.status).toBe(200);

              const textRes = await handler(
                new Request("http://127.0.0.1/api/code-index/search-text", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo, query: "routeIndexedHelper" }),
                }),
                requestContext,
              );
              expect(textRes.status).toBe(200);
              expect(
                (JSON.parse(await textRes.text()) as { matches: Array<unknown> }).matches,
              ).toHaveLength(1);

              const symRes = await handler(
                new Request("http://127.0.0.1/api/code-index/search-symbols", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo, query: "routeIndexedHelper" }),
                }),
                requestContext,
              );
              expect(symRes.status).toBe(200);
              expect(
                (JSON.parse(await symRes.text()) as { symbols: Array<unknown> }).symbols,
              ).toHaveLength(1);

              const fileSymRes = await handler(
                new Request("http://127.0.0.1/api/code-index/file-symbols", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo, relativePath: "src/httpDemo.ts" }),
                }),
                requestContext,
              );
              expect(fileSymRes.status).toBe(200);
              expect(
                (JSON.parse(await fileSymRes.text()) as { symbols: Array<unknown> }).symbols,
              ).toHaveLength(1);

              const ctxRes = await handler(
                new Request("http://127.0.0.1/api/code-index/retrieve-context", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({ cwd: realRepo, query: "routeIndexedHelper" }),
                }),
                requestContext,
              );
              expect(ctxRes.status).toBe(200);
              expect(JSON.parse(await ctxRes.text())).toMatchObject({
                embeddingsStatus: "deferred_adr_006",
              });

              // Invalid regex returns HTTP 400.
              const badRegexRes = await handler(
                new Request("http://127.0.0.1/api/code-index/search-text", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({
                    cwd: realRepo,
                    query: "[broken(",
                    useRegex: true,
                  }),
                }),
                requestContext,
              );
              expect(badRegexRes.status).toBe(400);

              // Unregistered workspace returns HTTP 403.
              const outsideRes = await handler(
                new Request("http://127.0.0.1/api/code-index/build", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${DEV_TOKEN}`,
                  },
                  body: encodeJsonRecord({ cwd: unregisteredDir }),
                }),
                requestContext,
              );
              expect(outsideRes.status).toBe(403);
            }),
          ({ dispose }) => Effect.promise(() => dispose()),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );

  it("includes 1MB-2MB parseable files in trigram-prefiltered searchText and refreshes ignore rules across reads", async () => {
    const root = makeTempDir("zain-z28-p1-p2-");
    const repoDir = NodePath.join(root, "repo");
    const storageRoot = NodePath.join(root, "storage");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    await initGitRepo(repoDir);

    // > 1 MB (MAX_INDEXABLE_FILE_BYTES) and <= 2 MB (rg --max-filesize 2M).
    const filler = "x".repeat(1_120_000);
    writeWorkspaceFile(
      repoDir,
      "src/generatedLarge.ts",
      `export const largePayloadFiller = "${filler}";\nexport const oversizedOnePointOneMbSentinel = 1;\n`,
    );
    writeWorkspaceFile(
      repoDir,
      "src/liveIgnoredTarget.ts",
      'export function liveToggleableSymbol() { return "LIVE_TOGGLE_CANARY"; }\n',
    );

    const service = makeTrackedIndexService({
      storageRoot,
      defaultCwd: repoDir,
      enableWatcher: false,
    });
    await service.buildIndex({ cwd: repoDir });

    const largeHits = await service.searchText({
      cwd: repoDir,
      query: "oversizedOnePointOneMbSentinel",
    });
    expect(largeHits.matches.map((m) => m.relativePath)).toEqual(["src/generatedLarge.ts"]);

    // Verify P2: editing .zainignore on disk immediately hides matching files across all read endpoints.
    writeWorkspaceFile(repoDir, ".zainignore", "src/liveIgnoredTarget.ts\n");
    expect(
      (await service.searchSymbols({ cwd: repoDir, query: "liveToggleableSymbol" })).symbols,
    ).toHaveLength(0);
    expect(
      await service.getFileSymbols({ cwd: repoDir, relativePath: "src/liveIgnoredTarget.ts" }),
    ).toMatchObject({ language: null, symbols: [] });
    expect(
      (await service.searchText({ cwd: repoDir, query: "LIVE_TOGGLE_CANARY" })).matches,
    ).toHaveLength(0);
    const ctx = await service.retrieveContext({
      cwd: repoDir,
      query: "liveToggleableSymbol LIVE_TOGGLE_CANARY",
      activeFilePath: "src/liveIgnoredTarget.ts",
    });
    expect(ctx.formattedPromptBlock).not.toContain("LIVE_TOGGLE_CANARY");
    expect(ctx.chunks).toHaveLength(0);
  });
});
