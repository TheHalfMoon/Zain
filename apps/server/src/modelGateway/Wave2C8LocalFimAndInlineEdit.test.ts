// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { EnvironmentHttpApi } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as EditorCompletionHttp from "./EditorCompletionHttp.ts";
import {
  createLocalEditorCompletionService,
  extractInlineEditReplacement,
  isSensitiveOrIgnoredEditorPath,
  layer as editorCompletionLayer,
  layerFromOptions,
  LocalEditorCompletionService,
  trimFimSuffixOverlap,
} from "./LocalEditorCompletionService.ts";
import { ModelRouteBudgetTracker } from "./ModelRouteBudget.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
  type ModelRouteRecord,
} from "./ModelRouteRegistry.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const DEV_TOKEN = "wave2c8-editor-completion-dev-token-long-enough";
const hostPlatform = HostProcess.Platform.defaultValue();

class EditorAiAuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeLocalRoute(
  overrides: Partial<Extract<ModelRouteRecord, { kind: "local_openai_compatible" }>> = {},
): Extract<ModelRouteRecord, { kind: "local_openai_compatible" }> {
  return {
    id: "local:openai-compatible:default",
    kind: "local_openai_compatible",
    label: "Local Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    processImage: null,
    allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
    sessionToken: null,
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: unprobedResult("local"),
    ...defaultBudgetFields(),
    maxTokensPerSession: 100_000,
    ...overrides,
  };
}

function allowOllamaListener() {
  return async () => ({
    pid: 4242,
    imagePath: "C:\\Program Files\\Ollama\\ollama.exe",
  });
}

describe("Wave 2C-8: Z-12 Local FIM & Inline Edit Service + HTTP Routes", () => {
  it("runs local FIM /v1/completions, auto-probes unprobed route, caches /v1/models discovery, trims suffix overlap, and charges budget", async () => {
    const registry = new ModelRouteRegistry([makeLocalRoute()]);
    const budgetTracker = new ModelRouteBudgetTracker();

    let modelsCalls = 0;
    let completionCalls = 0;
    const seenUrls: Array<string> = [];

    const service = createLocalEditorCompletionService({
      registry,
      budgetTracker,
      resolveLocalListeningProcess: allowOllamaListener(),
      fetch: async (urlInput, init) => {
        const url = typeof urlInput === "string" ? urlInput : String(urlInput);
        seenUrls.push(url);
        if (url.endsWith("/models")) {
          modelsCalls += 1;
          return new Response(
            JSON.stringify({
              data: [{ id: "nomic-embed-text:latest" }, { id: "qwen2.5-coder:1.5b" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/completions") && !url.endsWith("/chat/completions")) {
          completionCalls += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            model?: string;
            prompt?: string;
          };
          expect(body.model).toBe("qwen2.5-coder:1.5b");
          return new Response(
            JSON.stringify({
              choices: [{ text: "a + b;\n}" }],
              usage: { total_tokens: 18 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const first = await service.completeFim({
      relativePath: "src/math.ts",
      languageId: "typescript",
      prefix: "export function add(a: number, b: number) {\n  return ",
      suffix: ";\n}\n",
    });

    expect(first.skippedReason).toBeNull();
    expect(first.suggestion).toBe("a + b");
    expect(first.model).toBe("qwen2.5-coder:1.5b");
    expect(first.sampleCount).toBe(1);
    expect(first.p50Ms).not.toBeNull();
    expect(registry.get("local:openai-compatible:default")?.probe.fim).toBe("pass");
    // 1 /v1/models + 1 /v1/completions probe + 1 /v1/completions completion
    expect(modelsCalls).toBe(1);
    expect(completionCalls).toBe(2);

    // Second FIM reuses cached model discovery and cached fim pass verdict.
    const second = await service.completeFim({
      relativePath: "src/math.ts",
      languageId: "typescript",
      prefix: "export const x = ",
      suffix: "",
    });
    expect(second.suggestion).toBe("a + b;\n}");
    expect(second.sampleCount).toBe(2);
    expect(modelsCalls).toBe(1);
    expect(completionCalls).toBe(3);
    expect(seenUrls.every((u) => u.startsWith("http://127.0.0.1:11434/v1/"))).toBe(true);
    expect(
      budgetTracker.check(
        { id: "local:openai-compatible:default", maxTokensPerSession: 36, maxDurationMs: 60_000 },
        "editor:fim",
      ).ok,
    ).toBe(false);
    expect(
      budgetTracker.check(
        { id: "local:openai-compatible:default", maxTokensPerSession: 37, maxDurationMs: 60_000 },
        "editor:fim",
      ).ok,
    ).toBe(true);
  });

  it("cancels mid-flight FIM completion immediately via AbortController", async () => {
    const registry = new ModelRouteRegistry([
      makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
    ]);

    const controller = new AbortController();
    const service = createLocalEditorCompletionService({
      registry,
      resolveLocalListeningProcess: allowOllamaListener(),
      defaultModel: "qwen2.5-coder:1.5b",
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abortNow = () => reject(new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) {
            abortNow();
            return;
          }
          signal?.addEventListener("abort", abortNow, { once: true });
          queueMicrotask(() => controller.abort());
        }),
    });

    const pending = service.completeFim(
      {
        relativePath: "src/cancel.ts",
        languageId: "typescript",
        prefix: "const y = ",
        suffix: ";",
        model: "qwen2.5-coder:1.5b",
      },
      controller.signal,
    );

    await expect(pending).rejects.toMatchObject({
      _tag: "EditorCompletionError",
      code: "REQUEST_ABORTED",
      httpStatus: 499,
    });
  });

  it("enforces Z-11 zero-egress controls with 0 fetch calls on refused routes, hijacked listeners, relays, and budgets", async () => {
    let fetchCalls = 0;
    const countingFetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ choices: [{ text: "ok" }] }), { status: 200 });
    };

    // 1. Non-localhost FIM URL refused before any network I/O.
    const nonLocalService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([makeLocalRoute({ baseUrl: "https://api.example.com/v1" })]),
      fetch: countingFetch,
      defaultModel: "qwen2.5-coder:1.5b",
    });
    await expect(
      nonLocalService.completeFim({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "a",
        suffix: "b",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "NON_LOCALHOST_FIM_REFUSED", httpStatus: 403 });
    expect(fetchCalls).toBe(0);

    // 2. public-only route refused for private-code.
    const publicOnlyService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([makeLocalRoute({ data_classes_allowed: ["public"] })]),
      fetch: countingFetch,
      resolveLocalListeningProcess: allowOllamaListener(),
      defaultModel: "qwen2.5-coder:1.5b",
    });
    await expect(
      publicOnlyService.completeFim({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "a",
        suffix: "b",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "ROUTE_UNAUTHORIZED", httpStatus: 403 });
    expect(fetchCalls).toBe(0);

    // 3. Spoofed node.exe listener refused & dynamic hijack caught without cache masking.
    let dynamicListener = { pid: 1001, imagePath: "C:\\Ollama\\ollama.exe" };
    const dynamicService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([
        makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
      ]),
      resolveLocalListeningProcess: async () => dynamicListener,
      defaultModel: "qwen2.5-coder:1.5b",
      fetch: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ text: "1" }], usage: { total_tokens: 4 } }),
          { status: 200 },
        );
      },
    });
    const okRes = await dynamicService.completeFim({
      relativePath: "src/a.ts",
      languageId: "typescript",
      prefix: "const x = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(okRes.suggestion).toBe("1");
    expect(fetchCalls).toBe(1);

    dynamicListener = { pid: 9999, imagePath: "C:\\nodejs\\node.exe" };
    await expect(
      dynamicService.completeFim({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "const x = ",
        suffix: "",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_ENDPOINT_BINDING_REFUSED", httpStatus: 403 });
    expect(fetchCalls).toBe(1);

    // 4. Exhausted session budget fails 429 before fetch.
    fetchCalls = 0;
    const budgetTracker = new ModelRouteBudgetTracker();
    const tightBudgetService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([
        makeLocalRoute({
          probe: { ...unprobedResult("local"), fim: "pass" },
          maxTokensPerSession: 5,
        }),
      ]),
      budgetTracker,
      resolveLocalListeningProcess: allowOllamaListener(),
      defaultModel: "qwen2.5-coder:1.5b",
      fetch: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ text: "done" }], usage: { total_tokens: 10 } }),
          { status: 200 },
        );
      },
    });
    await tightBudgetService.completeFim({
      relativePath: "src/a.ts",
      languageId: "typescript",
      prefix: "const y = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(fetchCalls).toBe(1);
    await expect(
      tightBudgetService.completeFim({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "const y = ",
        suffix: "",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED", httpStatus: 429 });
    expect(fetchCalls).toBe(1);

    // 5. Third-party relay (nararouter) & non-localhost unpinned endpoint refused on inline edit.
    fetchCalls = 0;
    const inlineRelayService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([
        {
          id: "nararouter",
          kind: "hosted_agent",
          driverKind: "nararouter",
          label: "Blocked Relay",
          effectiveBaseUrl: null,
          data_classes_allowed: ["public", "private-code"],
          probe: unprobedResult("remote"),
          ...defaultBudgetFields(),
        },
        makeLocalRoute({
          id: "local:rogue-remote",
          baseUrl: "https://rogue.example.com/v1",
        }),
        makeLocalRoute({
          id: "local:fim-failed",
          probe: { ...unprobedResult("local"), fim: "fail" },
        }),
      ]),
      resolveLocalListeningProcess: allowOllamaListener(),
      fetch: countingFetch,
      defaultModel: "qwen2.5-coder:1.5b",
    });
    await expect(
      inlineRelayService.runInlineEdit({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "",
        selection: "x",
        suffix: "",
        instruction: "rename x",
        routeId: "nararouter",
      }),
    ).rejects.toMatchObject({ code: "RELAY_REFUSED", httpStatus: 403 });
    await expect(
      inlineRelayService.runInlineEdit({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "",
        selection: "x",
        suffix: "",
        instruction: "rename x",
        routeId: "local:rogue-remote",
      }),
    ).rejects.toMatchObject({ code: "ENDPOINT_UNAUTHORIZED", httpStatus: 403 });
    // 6. probe.fim === "fail" refuses FIM before GET /v1/models discovery even when model is omitted.
    await expect(
      inlineRelayService.completeFim({
        relativePath: "src/a.ts",
        languageId: "typescript",
        prefix: "const a = ",
        suffix: ";",
        routeId: "local:fim-failed",
      }),
    ).rejects.toMatchObject({ code: "FIM_CAPABILITY_UNAUTHORIZED", httpStatus: 403 });
    expect(fetchCalls).toBe(0);
  });

  it("blocks sensitive files, real .gitignore rules, ReDoS-safe .zainignore, out-of-boundary cwd, and redacts credentials", async () => {
    const repoDir = makeTempDir("zain-w2c8-repo-");
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: repoDir });
    NodeFS.writeFileSync(NodePath.join(repoDir, ".gitignore"), "ignored-dir/\n", "utf8");
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".zainignore"),
      "a/**/**/**/**/**/b\ncustom-secret/*.txt\nzain-secret-dir/\n",
      "utf8",
    );
    NodeFS.mkdirSync(NodePath.join(repoDir, "ignored-dir"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repoDir, "custom-secret"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repoDir, "zain-secret-dir"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });

    let fetchCalls = 0;
    let lastRequestBody = "";
    const registry = new ModelRouteRegistry([
      makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
    ]);

    const service = createLocalEditorCompletionService({
      registry,
      defaultCwd: repoDir,
      assertAllowedWorkspace: async (realCwd) => realCwd === NodeFS.realpathSync(repoDir),
      resolveLocalListeningProcess: allowOllamaListener(),
      defaultModel: "qwen2.5-coder:1.5b",
      fetch: async (_url, init) => {
        fetchCalls += 1;
        lastRequestBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({ choices: [{ text: "42;" }], usage: { total_tokens: 8 } }),
          { status: 200 },
        );
      },
    });

    const excludedPaths = [
      ".env",
      ".env.local",
      "secrets/server.key",
      ".ssh/id_ed25519",
      ".git/config",
      ".aws/./credentials",
      ".aws//credentials",
      ".docker/./config.json",
      ".docker//config.json",
      ".aws/credentials/",
      ".",
      "././custom-secret/notes.txt",
      "ignored-dir/token.ts",
      "custom-secret/notes.txt",
      "zain-secret-dir/nested.ts",
      "nested/zain-secret-dir/deep.ts",
      "a/b",
    ];
    for (const excluded of excludedPaths) {
      const fimRes = await service.completeFim({
        relativePath: excluded,
        languageId: "plaintext",
        prefix: "SECRET=",
        suffix: "",
        model: "qwen2.5-coder:1.5b",
      });
      expect(fimRes.skippedReason).toBe("ignored_or_sensitive_path");
      expect(fimRes.suggestion).toBe("");

      await expect(
        service.runInlineEdit({
          relativePath: excluded,
          languageId: "plaintext",
          prefix: "",
          selection: "SECRET=1",
          suffix: "",
          instruction: "mask",
          model: "qwen2.5-coder:1.5b",
        }),
      ).rejects.toMatchObject({ code: "SENSITIVE_OR_IGNORED_PATH", httpStatus: 403 });
    }
    expect(fetchCalls).toBe(0);

    // Out-of-boundary cwd is refused cleanly before any upstream request.
    const outsideDir = makeTempDir("zain-w2c8-outside-");
    const outsideFim = await service.completeFim({
      cwd: outsideDir,
      relativePath: "src/app.ts",
      languageId: "typescript",
      prefix: "const a = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(outsideFim.skippedReason).toBe("workspace_outside_boundary");
    await expect(
      service.runInlineEdit({
        cwd: outsideDir,
        relativePath: "src/app.ts",
        languageId: "typescript",
        prefix: "",
        selection: "a",
        suffix: "",
        instruction: "rename",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_OUTSIDE_BOUNDARY", httpStatus: 403 });
    // Windows UNC / SMB paths are refused before touching the filesystem.
    const uncFim = await service.completeFim({
      cwd: "\\\\attacker.example\\share",
      relativePath: "src/app.ts",
      languageId: "typescript",
      prefix: "const a = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(uncFim.skippedReason).toBe("workspace_outside_boundary");
    await expect(
      service.runInlineEdit({
        cwd: "\\\\attacker.example\\share",
        relativePath: "src/app.ts",
        languageId: "typescript",
        prefix: "",
        selection: "a",
        suffix: "",
        instruction: "rename",
        model: "qwen2.5-coder:1.5b",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_OUTSIDE_BOUNDARY", httpStatus: 403 });
    expect(fetchCalls).toBe(0);

    // Linear ReDoS test path ("a/x/.../x/c") completes cleanly & safe path sends redacted prompt.
    const deepPath = `a/${"x/".repeat(40)}c.ts`;
    expect(await isSensitiveOrIgnoredEditorPath(deepPath, repoDir)).toBe(false);

    const redactionRes = await service.completeFim({
      relativePath: "src/client.ts",
      languageId: "typescript",
      prefix:
        'const hdr = "Authorization: Bearer sk-ant-api03-verysecretvalue1234567890";\nreturn ',
      suffix: ";",
      model: "qwen2.5-coder:1.5b",
    });
    expect(redactionRes.suggestion).toBe("42");
    expect(fetchCalls).toBe(1);
    expect(lastRequestBody).not.toContain("sk-ant-api03-verysecretvalue1234567890");
    expect(trimFimSuffixOverlap("return 1\n", ";\n}")).toBe("return 1\n");
    expect(trimFimSuffixOverlap("return 1;\n", ";\n}")).toBe("return 1");
    expect(trimFimSuffixOverlap("a + b;", ";\n}")).toBe("a + b");
  });

  it("auto-disables FIM after slow p50 samples unless allowAboveThreshold is explicitly set", async () => {
    let fetchCalls = 0;
    const registry = new ModelRouteRegistry([
      makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
    ]);

    const service = createLocalEditorCompletionService({
      registry,
      resolveLocalListeningProcess: allowOllamaListener(),
      thresholdP50Ms: -1,
      autoDisableMinSamples: 5,
      defaultModel: "qwen2.5-coder:1.5b",
      fetch: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ text: "ok" }], usage: { total_tokens: 4 } }),
          { status: 200 },
        );
      },
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await service.completeFim({
        relativePath: "src/slow.ts",
        languageId: "typescript",
        prefix: "const v = ",
        suffix: "",
        model: "qwen2.5-coder:1.5b",
      });
      expect(res.skippedReason).toBeNull();
    }
    expect(fetchCalls).toBe(5);
    expect(service.getStatus().autoDisabled).toBe(true);

    // Call 6 short-circuits cleanly without hitting upstream fetch.
    const paused = await service.completeFim({
      relativePath: "src/slow.ts",
      languageId: "typescript",
      prefix: "const v = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(paused.skippedReason).toBe("auto_disabled_latency");
    expect(paused.autoDisabled).toBe(true);
    expect(paused.suggestion).toBe("");
    expect(fetchCalls).toBe(5);

    // Explicit user override bypasses auto-pause.
    const forced = await service.completeFim({
      relativePath: "src/slow.ts",
      languageId: "typescript",
      prefix: "const v = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
      allowAboveThreshold: true,
    });
    expect(forced.skippedReason).toBeNull();
    expect(forced.suggestion).toBe("ok");
    expect(fetchCalls).toBe(6);
  });

  it("proves 3 negative mutation controls flip behavior when bypassForTest flags are turned on", async () => {
    const publicOnlyRegistry = new ModelRouteRegistry([
      makeLocalRoute({
        data_classes_allowed: ["public"],
        probe: { ...unprobedResult("local"), fim: "pass" },
      }),
    ]);

    // Control 1: disableRouteAuthGuard lets public-only route proceed instead of 403 ROUTE_UNAUTHORIZED.
    const mutatedAuthService = createLocalEditorCompletionService({
      registry: publicOnlyRegistry,
      resolveLocalListeningProcess: allowOllamaListener(),
      defaultModel: "qwen2.5-coder:1.5b",
      bypassForTest: { disableRouteAuthGuard: true },
      fetch: async () =>
        new Response(JSON.stringify({ choices: [{ text: "mutated" }] }), { status: 200 }),
    });
    const authRes = await mutatedAuthService.completeFim({
      relativePath: "src/m1.ts",
      languageId: "typescript",
      prefix: "a = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(authRes.suggestion).toBe("mutated");

    // Control 2: disableLocalBindingGuard ignores spoofed node.exe listener instead of 403 LOCAL_ENDPOINT_BINDING_REFUSED.
    const mutatedBindingService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([
        makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
      ]),
      resolveLocalListeningProcess: async () => ({ pid: 777, imagePath: "C:\\bad\\node.exe" }),
      defaultModel: "qwen2.5-coder:1.5b",
      bypassForTest: { disableLocalBindingGuard: true },
      fetch: async () =>
        new Response(JSON.stringify({ choices: [{ text: "spoofed-ok" }] }), { status: 200 }),
    });
    const bindRes = await mutatedBindingService.completeFim({
      relativePath: "src/m2.ts",
      languageId: "typescript",
      prefix: "b = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(bindRes.suggestion).toBe("spoofed-ok");

    // Control 3: disableLatencyAutoDisableGuard never flips autoDisabled=true even when p50 > threshold.
    const mutatedLatencyService = createLocalEditorCompletionService({
      registry: new ModelRouteRegistry([
        makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
      ]),
      resolveLocalListeningProcess: allowOllamaListener(),
      thresholdP50Ms: -1,
      autoDisableMinSamples: 5,
      defaultModel: "qwen2.5-coder:1.5b",
      bypassForTest: { disableLatencyAutoDisableGuard: true },
      fetch: async () => {
        return new Response(JSON.stringify({ choices: [{ text: "still-running" }] }), {
          status: 200,
        });
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await mutatedLatencyService.completeFim({
        relativePath: "src/m3.ts",
        languageId: "typescript",
        prefix: "c = ",
        suffix: "",
        model: "qwen2.5-coder:1.5b",
      });
    }
    expect(mutatedLatencyService.getStatus().autoDisabled).toBe(false);
    const call6 = await mutatedLatencyService.completeFim({
      relativePath: "src/m3.ts",
      languageId: "typescript",
      prefix: "c = ",
      suffix: "",
      model: "qwen2.5-coder:1.5b",
    });
    expect(call6.skippedReason).toBeNull();
    expect(call6.suggestion).toBe("still-running");
  });

  it.live(
    "enforces auth scopes, response security headers, and markdown fence unwrap across /api/editor-ai/{status,fim,inline-edit}",
    () =>
      Effect.gen(function* () {
        const tmpRoot = makeTempDir("zain-w2c8-http-");
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, {}),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
        const layerConfig = Layer.effect(
          ServerConfig.ServerConfig,
          Effect.gen(function* () {
            const cfg = yield* ServerConfig.ServerConfig;
            return {
              ...cfg,
              mode: "web",
              devUrl: new URL("http://127.0.0.1:5173"),
              devAuthToken: Redacted.make(DEV_TOKEN),
            } satisfies ServerConfig.ServerConfig["Service"];
          }),
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c8-cfg-" })));

        const layerAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
          Layer.provide(hostLayer),
        );

        const registry = new ModelRouteRegistry([
          makeLocalRoute({ probe: { ...unprobedResult("local"), fim: "pass" } }),
        ]);
        const completionLayer = layerFromOptions({
          registry,
          resolveLocalListeningProcess: allowOllamaListener(),
          defaultModel: "qwen2.5-coder:1.5b",
          fetch: async (urlInput) => {
            const url = typeof urlInput === "string" ? urlInput : String(urlInput);
            if (url.endsWith("/chat/completions")) {
              return new Response(
                JSON.stringify({
                  choices: [{ message: { content: "```ts\nreturn name.toUpperCase();\n```" } }],
                  usage: { total_tokens: 14 },
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({ choices: [{ text: "name.trim()" }], usage: { total_tokens: 9 } }),
              { status: 200 },
            );
          },
        });

        const layerHttp = Layer.mergeAll(
          HttpApiBuilder.layer(EditorAiAuthTestApi).pipe(
            Layer.provide(AuthHttp.layer),
            Layer.provide(AuthHttp.layerAuthenticatedAuth),
          ),
          EditorCompletionHttp.layer,
        ).pipe(
          Layer.provideMerge(layerAuth),
          Layer.provideMerge(completionLayer),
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
          getOrCreateRandom: () => Effect.die("Not used in HTTP editor completion tests."),
          remove: () => Effect.void,
        });
        const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
          Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
        );

        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
          ({ handler }) =>
            Effect.tryPromise(async () => {
              // Unauthenticated must be rejected 401.
              const unauth = await handler(
                new Request("http://127.0.0.1/api/editor-ai/status"),
                requestContext,
              );
              expect(unauth.status).toBe(401);

              // Read-only cookie can read status (with no-store + nosniff) but gets 403 on mutations.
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

              const statusRes = await handler(
                new Request("http://127.0.0.1/api/editor-ai/status", {
                  headers: { cookie: readCookie },
                }),
                requestContext,
              );
              expect(statusRes.status).toBe(200);
              expect(statusRes.headers.get("cache-control")).toBe("private, no-store");
              expect(statusRes.headers.get("x-content-type-options")).toBe("nosniff");
              const statusJson = JSON.parse(await statusRes.text()) as {
                recommendedModel: string;
                fimProbe: string;
              };
              expect(statusJson.recommendedModel).toBe("qwen2.5-coder:1.5b");
              expect(statusJson.fimProbe).toBe("pass");

              const readOnlyFim = await handler(
                new Request("http://127.0.0.1/api/editor-ai/fim", {
                  method: "POST",
                  headers: { "content-type": "application/json", cookie: readCookie },
                  body: encodeJsonRecord({
                    relativePath: "src/a.ts",
                    languageId: "typescript",
                    prefix: "return ",
                    suffix: ";",
                  }),
                }),
                requestContext,
              );
              expect(readOnlyFim.status).toBe(403);

              // Operate Bearer token succeeds on both /fim and /inline-edit (stripping markdown fences).
              const fimOk = await handler(
                new Request("http://127.0.0.1/api/editor-ai/fim", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${DEV_TOKEN}`,
                  },
                  body: encodeJsonRecord({
                    relativePath: "src/a.ts",
                    languageId: "typescript",
                    prefix: "return ",
                    suffix: ";",
                  }),
                }),
                requestContext,
              );
              expect(fimOk.status).toBe(200);
              const fimJson = JSON.parse(await fimOk.text()) as { suggestion: string };
              expect(fimJson.suggestion).toBe("name.trim()");

              const inlineOk = await handler(
                new Request("http://127.0.0.1/api/editor-ai/inline-edit", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${DEV_TOKEN}`,
                  },
                  body: encodeJsonRecord({
                    relativePath: "src/a.ts",
                    languageId: "typescript",
                    prefix: "function greet(name: string) {\n  ",
                    selection: "return name;",
                    suffix: "\n}",
                    instruction: "uppercase name",
                  }),
                }),
                requestContext,
              );
              expect(inlineOk.status).toBe(200);
              const inlineJson = JSON.parse(await inlineOk.text()) as { replacement: string };
              expect(inlineJson.replacement).toBe("return name.toUpperCase();");
              expect(extractInlineEditReplacement("```ts\nconst x = 1;\n```")).toBe("const x = 1;");
            }),
          ({ dispose }) => Effect.promise(() => dispose()),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );

  it.live(
    "fails closed in LocalEditorCompletionService.layer when Desktop ServerConfig.cwd is $HOME or no workspace boundary is provided",
    () =>
      Effect.gen(function* () {
        const homeRoot = makeTempDir("zain-w2c8-desktop-home-");
        const homeChild = NodePath.join(homeRoot, "Documents");
        NodeFS.mkdirSync(homeChild, { recursive: true });

        const layerDesktopConfig = Layer.effect(
          ServerConfig.ServerConfig,
          Effect.gen(function* () {
            const cfg = yield* ServerConfig.ServerConfig;
            return {
              ...cfg,
              mode: "desktop",
              cwd: homeRoot,
            } satisfies ServerConfig.ServerConfig["Service"];
          }),
        ).pipe(Layer.provide(ServerConfig.layerTest(homeRoot, { prefix: "zain-w2c8-dt-" })));

        const layerDesktopService = editorCompletionLayer.pipe(
          Layer.provide(layerDesktopConfig),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeRoot)),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const svc = yield* LocalEditorCompletionService;
          const withHomeChild = yield* Effect.promise(() =>
            svc.completeFim({
              cwd: homeChild,
              relativePath: "notes.ts",
              languageId: "typescript",
              prefix: "const n = ",
              suffix: "",
              model: "qwen2.5-coder:1.5b",
            }),
          );
          expect(withHomeChild.skippedReason).toBe("workspace_outside_boundary");

          const omittedCwd = yield* Effect.promise(() =>
            svc.completeFim({
              relativePath: "notes.ts",
              languageId: "typescript",
              prefix: "const n = ",
              suffix: "",
              model: "qwen2.5-coder:1.5b",
            }),
          );
          expect(omittedCwd.skippedReason).toBe("workspace_outside_boundary");
        }).pipe(Effect.provide(layerDesktopService));

        // Also verify layer fails closed when neither ServerConfig nor KnownWorkspaces is provided.
        yield* Effect.gen(function* () {
          const svc = yield* LocalEditorCompletionService;
          const noBoundary = yield* Effect.promise(() =>
            svc.completeFim({
              cwd: homeChild,
              relativePath: "notes.ts",
              languageId: "typescript",
              prefix: "const n = ",
              suffix: "",
              model: "qwen2.5-coder:1.5b",
            }),
          );
          expect(noBoundary.skippedReason).toBe("workspace_outside_boundary");
        }).pipe(Effect.provide(editorCompletionLayer));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );
});
