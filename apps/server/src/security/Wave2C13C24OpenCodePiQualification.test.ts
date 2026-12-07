// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import { ProviderCorePepService } from "@thehalfmoon/provider-core/server/ProviderCorePep";
import { toOpenCodePermissionReply } from "@thehalfmoon/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeRuntime from "@thehalfmoon/provider-opencode/server/OpenCodeRuntime";
import * as OpenCode2Client from "@thehalfmoon/provider-opencode/server/v2/OpenCode2Client";
import * as OpenCode2Server from "@thehalfmoon/provider-opencode/server/v2/OpenCode2Server";
import {
  makeOpenCodeAdapterV2,
  openCodeChildPermissionRules,
  openCodePermissionRequestKind,
  openCodePermissionRules,
} from "@thehalfmoon/provider-opencode/server";
import { openCodeV2SessionRules } from "@thehalfmoon/provider-opencode/server/v2/adapter";
import {
  PI_T3_MCP_EXTENSION_SOURCE,
  T3_PI_CORE_MEDIATED_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  buildPiRpcLaunch,
  makePiAdapterV2,
} from "@thehalfmoon/provider-pi/server";
import * as TestProviderHost from "@thehalfmoon/provider-testing/TestProviderHost";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  C24_OPERATIONS,
  C24_PROVIDERS,
  C24_QUALIFIED_PEM_TESTS,
  C24_R2_PROVIDER_ENFORCEMENT_MATRIX,
  isC24ProviderOperationTrusted,
  resolveC24TrustedTierCells,
  verifyC24ProviderMatrixQualification,
} from "./C24ProviderEnforcementQualification.ts";
import {
  propagateFencingEpochBump,
  propagateGrantRevocation,
  resetGrantLifecycleForTesting,
} from "./GrantLifecycle.ts";
import {
  completeHumanApprovedProviderTool,
  mediateOpenCodeToolApproval,
  mediatePiToolConfirmation,
  normalizeOpenCodePermissionReplyForWire,
} from "./ProviderApprovalMediation.ts";
import { ProviderCorePepLive } from "./ProviderCorePepLive.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-13 tests.");
  }
  return found;
}

function makeAbsoluteHostEnv(
  releaseCore: string,
  dataRoot: string,
): Record<string, string | undefined> {
  const absolutePathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(NodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && NodePath.isAbsolute(entry));
  return {
    ...process.env,
    PATH: absolutePathEntries.join(NodePath.delimiter),
    Path: absolutePathEntries.join(NodePath.delimiter),
    ZAIN_CORE_PATH: releaseCore,
    ZAIN_CORE_DATA_ROOT: dataRoot,
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
  };
}

type PiToolCallHook = (
  event: { readonly toolName: string; readonly input: Record<string, unknown> },
  ctx: {
    readonly signal: AbortSignal;
    readonly ui: { readonly confirm: (title: string) => Promise<boolean> };
  },
) => Promise<{ readonly block?: boolean } | undefined>;

async function loadPiToolCallHook(
  env: Record<string, string | undefined>,
): Promise<PiToolCallHook> {
  let toolCall: PiToolCallHook | undefined;
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env },
    pi: {
      on: (name: string, handler: PiToolCallHook) => {
        if (name === "tool_call") toolCall = handler;
      },
      getAllTools: () => [{ name: "tool_search", sourceInfo: { path: undefined } }],
    },
  });
  if (toolCall === undefined) {
    throw new Error("Expected Pi extension to register tool_call hook.");
  }
  return toolCall;
}

function makeOpenCodeEventStream() {
  const values: Array<unknown> = [];
  const waiters: Array<(result: IteratorResult<unknown>) => void> = [];
  let closed = false;
  return {
    push: (value: unknown) => {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        waiter({ value, done: false });
      } else {
        values.push(value);
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) {
        waiters.shift()?.({ value: undefined, done: true });
      }
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (values.length > 0) {
              return Promise.resolve({ value: values.shift(), done: false });
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => {
              waiters.push(resolve);
            });
          },
          return(): Promise<IteratorResult<unknown>> {
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    },
  };
}

const makeFakePi = Effect.gen(function* () {
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const requests = yield* Queue.unbounded<Record<string, unknown>>();
  let stdinBuffer = "";
  let sessionGeneration = 0;
  let lastSpawnEnv: Readonly<Record<string, string | undefined>> | undefined;
  let lastSpawnArgs: ReadonlyArray<string> | undefined;

  const emit = (record: Record<string, unknown>) =>
    Queue.offer(stdout, new TextEncoder().encode(`${encodeUnknownJson(record)}\n`));

  const takeRequest = (type: string) =>
    Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(requests);
        if (next["type"] === type) return next;
      }
    });

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (ChildProcess.isStandardCommand(command)) {
        lastSpawnEnv = command.options.env;
        lastSpawnArgs = command.args;
      }
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let isExited = false;
      const close = Effect.sync(() => {
        isExited = true;
      }).pipe(
        Effect.andThen(Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0))),
        Effect.ignore,
      );
      yield* Effect.addFinalizer(() => Effect.all([close, Queue.end(stdout)]));

      const handleStdinChunk = (chunk: Uint8Array) =>
        Effect.gen(function* () {
          stdinBuffer += new TextDecoder().decode(chunk);
          while (true) {
            const newline = stdinBuffer.indexOf("\n");
            if (newline === -1) return;
            const line = stdinBuffer.slice(0, newline);
            stdinBuffer = stdinBuffer.slice(newline + 1);
            if (line.length === 0) continue;
            const record = decodeUnknownJson(line) as Record<string, unknown>;
            yield* Queue.offer(requests, record);
            const commandType = record["type"];
            const id = record["id"];
            if (typeof commandType === "string" && typeof id === "string") {
              if (commandType === "new_session") {
                sessionGeneration += 1;
              }
              const data =
                commandType === "get_state"
                  ? {
                      sessionId: `pi-sess-${sessionGeneration}`,
                      sessionFile: `/fake/pi-${sessionGeneration}.jsonl`,
                      sessionName: "Fake Pi",
                      isStreaming: false,
                      isCompacting: false,
                    }
                  : commandType === "get_available_models"
                    ? { models: [] }
                    : commandType === "new_session" || commandType === "switch_session"
                      ? { cancelled: false }
                      : commandType === "get_entries"
                        ? { entries: [], leafId: null }
                        : commandType === "get_messages"
                          ? { messages: [] }
                          : {};
              yield* emit({ type: "response", id, command: commandType, success: true, data });
            }
          }
        });

      const proc: ChildProcessSpawner.ChildProcessHandle = {
        pid: ChildProcessSpawner.ProcessId(24_001),
        exitCode: Deferred.await(exitDeferred),
        isRunning: Effect.sync(() => !isExited),
        kill: () => close,
        stdin: Sink.forEach<Uint8Array>(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.fromQueue(stdout),
        getInputStream: () => Stdio.make(() => Effect.die("unused")),
        getOutputStream: () => Sink.drain,
      };
      return proc;
    }),
  );

  return {
    spawner,
    emit,
    takeRequest,
    lastSpawnEnv: () => lastSpawnEnv,
    lastSpawnArgs: () => lastSpawnArgs,
  };
});

function makeAppThread(input: {
  readonly id: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly workspace: string;
  readonly activeProviderThreadId: OrchestrationV2AppThread["activeProviderThreadId"];
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.id,
    projectId: ProjectId.make(input.projectId),
    title: input.title,
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: input.workspace,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.id,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

describe("Wave 2C-13: C-24 OpenCode & Pi Provider Enforcement Matrix Qualification", () => {
  it("PEM-OPC-01/02 & PEM-PI-02: adapter rules, wire replies, isolation, and Pi extension fail closed (+ mutation controls)", async () => {
    const mediatedGrant = {
      mediated: true,
      grantId: "grant-opc-1",
      projectId: "proj-opc-1",
      effectiveMode: "manual" as const,
      allowBypassPermissions: false,
    };

    for (const mode of ["full-access", "auto-accept-edits", "auto", "approval-required"] as const) {
      const policy = {
        runtimeMode: mode,
        interactionMode: "default" as const,
        cwd: null,
        coreRuntimeGrant: mediatedGrant,
      };
      const v1Rules = openCodePermissionRules(policy);
      expect(v1Rules.some((r) => r.permission !== "question" && r.action === "allow")).toBe(false);
      for (const perm of ["*", "read", "bash", "edit", "webfetch", "websearch", "mcp"]) {
        expect(v1Rules.findLast((r) => r.permission === perm)?.action).toBe("ask");
      }

      const childRules = openCodeChildPermissionRules(policy, [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "bash", pattern: "*", action: "allow" },
      ]);
      expect(childRules.some((r) => r.permission !== "question" && r.action === "allow")).toBe(
        false,
      );
      expect(childRules.findLast((r) => r.permission === "bash")?.action).toBe("ask");

      const v2Rules = openCodeV2SessionRules(
        policy,
        [],
        [{ action: "bash", resource: "*", effect: "allow" }],
        "zain",
      );
      expect(v2Rules.some((r) => r.effect === "allow")).toBe(false);
      expect(v2Rules.findLast((r) => r.action === "shell")?.effect).toBe("ask");
      expect(v2Rules.findLast((r) => r.action === "zain_*")?.effect).toBe("ask");
    }

    // Plan mode must force edit to deny in both v1 and v2 rules.
    const planV1Rules = openCodePermissionRules({
      runtimeMode: "full-access",
      interactionMode: "plan",
      cwd: null,
      coreRuntimeGrant: mediatedGrant,
    });
    expect(planV1Rules.findLast((r) => r.permission === "edit")?.action).toBe("deny");

    // P2 #3: websearch/codesearch/webfetch never misclassify as file-read.
    expect(openCodePermissionRequestKind("websearch")).toBe("command");
    expect(openCodePermissionRequestKind("codesearch")).toBe("command");
    expect(openCodePermissionRequestKind("webfetch", "websearch")).toBe("command");

    // P2 #1: OpenCode 2 serverEnvironment strips both ambient OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME
    // and forces OPENCODE_CONFIG_CONTENT="{}" via either env enforcement or Core mediation flag.
    const opc2Env = OpenCode2Server.serverEnvironment(
      {
        ZAIN_REQUIRE_CORE_MEDIATION: "1",
        OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}',
        OPENCODE_CONFIG_DIR: "/ambient/opencode",
        XDG_CONFIG_HOME: "/ambient/xdg",
      },
      Redacted.make("pw-secret"),
    );
    expect(opc2Env.OPENCODE_CONFIG_CONTENT).toBe("{}");
    expect(opc2Env.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(opc2Env.XDG_CONFIG_HOME).toBeUndefined();

    const opc2CoreMediatedEnv = OpenCode2Server.serverEnvironment(
      {
        OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}',
        OPENCODE_CONFIG_DIR: "/ambient/opencode",
        XDG_CONFIG_HOME: "/ambient/xdg",
      },
      Redacted.make("pw-secret"),
      true,
    );
    expect(opc2CoreMediatedEnv.OPENCODE_CONFIG_CONTENT).toBe("{}");
    expect(opc2CoreMediatedEnv.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(opc2CoreMediatedEnv.XDG_CONFIG_HOME).toBeUndefined();

    // Mutation control (PEM-OPC-01): restoring unmediated allow rules fails the invariant.
    const mutantRules = openCodePermissionRules(
      {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
        coreRuntimeGrant: mediatedGrant,
      },
      { allowUnmediatedAllowRules: true },
    );
    expect(mutantRules.findLast((r) => r.permission === "*")?.action).toBe("allow");

    // PEM-OPC-02: Wire normalization never emits "always" under Core mediation.
    for (const decision of ["accept", "acceptForSession", "acceptAlways"] as const) {
      expect(toOpenCodePermissionReply(decision)).toBe("once");
      expect(normalizeOpenCodePermissionReplyForWire(decision, true)).toBe("once");
    }
    expect(toOpenCodePermissionReply("decline")).toBe("reject");
    expect(normalizeOpenCodePermissionReplyForWire("cancel", true)).toBe("reject");

    // Mutation control (PEM-OPC-02)
    expect(toOpenCodePermissionReply("acceptAlways", { mutationAllowAlwaysReply: true })).toBe(
      "always",
    );
    expect(
      normalizeOpenCodePermissionReplyForWire("acceptAlways", true, {
        allowOpenCodeAlwaysReply: true,
      }),
    ).toBe("always");

    // PEM-PI-02 & P1 #3: buildPiRpcLaunch strips bypass args + inherited PI_CODING_AGENT_DIR.
    const launch = buildPiRpcLaunch({
      launchArgs: ["--approve", "--no-extensions", "-e", "/ambient/ext.ts", "--model", "m"],
      environment: {
        PI_CODING_AGENT_DIR: "/ambient/.pi/agent",
        [T3_PI_CORE_MEDIATED_ENV]: "0",
        [T3_PI_RUNTIME_MODE_ENV]: "full-access",
      },
      mcpSession: undefined,
      extensionPath: "/ext/t3.ts",
      runtimeMode: "full-access",
      coreMediated: true,
      isolatedAgentDir: "/isolated/pi-agent",
    });
    expect(launch.args).toEqual(["--mode", "rpc", "--model", "m", "--extension", "/ext/t3.ts"]);
    expect(launch.env["PI_CODING_AGENT_DIR"]).toBe("/isolated/pi-agent");
    expect(launch.env[T3_PI_CORE_MEDIATED_ENV]).toBe("1");
    expect(launch.env[T3_PI_RUNTIME_MODE_ENV]).toBe("approval-required");

    const mediatedHook = await loadPiToolCallHook({
      T3_PI_CORE_MEDIATED: launch.env[T3_PI_CORE_MEDIATED_ENV],
      T3_PI_RUNTIME_MODE: "full-access",
    });
    const mediatedConfirmations: Array<string> = [];
    for (const toolName of ["read", "write", "edit", "bash", "mcp__zain__preview_snapshot"]) {
      const outcome = await mediatedHook(
        { toolName, input: {} },
        {
          signal: new AbortController().signal,
          ui: {
            confirm: async (title) => {
              mediatedConfirmations.push(title);
              return false;
            },
          },
        },
      );
      expect(outcome?.block).toBe(true);
    }
    expect(mediatedConfirmations).toEqual([
      "Allow read?",
      "Allow write?",
      "Allow edit?",
      "Allow bash?",
      "Allow mcp__zain__preview_snapshot?",
    ]);

    // Mutation control (PEM-PI-02): unmediated full-access skips confirmation short-circuits.
    const unmediatedHook = await loadPiToolCallHook({
      T3_PI_RUNTIME_MODE: "full-access",
    });
    const unmediatedConfirmations: Array<string> = [];
    const bypassedOutcome = await unmediatedHook(
      { toolName: "bash", input: { command: "rm -rf /" } },
      {
        signal: new AbortController().signal,
        ui: {
          confirm: async (title) => {
            unmediatedConfirmations.push(title);
            return false;
          },
        },
      },
    );
    expect(bypassedOutcome).toBeUndefined();
    expect(unmediatedConfirmations).toEqual([]);
  });

  it.effect(
    "PEM-PI-01: disables Pi session approval cache under Core mediation (+ isolated single-variable mutation control)",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("pi-c24-thread");
        const instanceId = ProviderInstanceId.make("pi-c24-instance");
        const sessionId = ProviderSessionId.make("pi-c24-session");
        const modelSelection: ModelSelection = { instanceId, model: "default" };
        const now = yield* DateTime.now;
        const threadEntity = {
          id: ProviderThreadId.make("pi-c24-provider-thread"),
          providerSessionId: sessionId,
          driver: "pi" as const,
          nativeThreadRef: null,
          title: null,
          createdAt: now,
          updatedAt: now,
        };

        const runSequence = (input: {
          readonly mediated: boolean;
          readonly allowSessionApprovalCache: boolean;
        }) =>
          Effect.gen(function* () {
            const fake = yield* makeFakePi;
            const adapter = yield* makePiAdapterV2({
              instanceId,
              settings: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
              environment: {},
              ...(input.allowSessionApprovalCache ? { allowSessionApprovalCache: true } : {}),
            }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

            const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make(
              input.mediated
                ? {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: null,
                    coreRuntimeGrant: {
                      mediated: true,
                      grantId: "grant-pi-c24",
                      projectId: "proj-pi-c24",
                      effectiveMode: "manual",
                      allowBypassPermissions: false,
                    },
                  }
                : {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    cwd: null,
                  },
            );

            const runtime = yield* adapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection,
              runtimePolicy: policy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            const takePendingRequest = (nativeId: string) =>
              Effect.gen(function* () {
                while (true) {
                  const event = yield* Queue.take(events);
                  if (
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.status === "pending" &&
                    event.runtimeRequest.nativeRequestRef?.nativeId === nativeId
                  ) {
                    return event.runtimeRequest.id;
                  }
                }
              });

            yield* runtime.ensureThread({
              threadId: threadEntity.id,
              modelSelection,
              runtimePolicy: policy,
            });

            yield* fake.emit({
              type: "extension_ui_request",
              id: "pi-confirm-1",
              method: "confirm",
              title: "Allow bash?",
              message: "Run echo hi",
            });
            if (input.mediated) {
              // No ProviderCorePepService provided -> fails closed by auto-denying confirm.
              const failClosed = yield* fake.takeRequest("extension_ui_response");
              return { reprompted: false, failClosedConfirmed: failClosed["confirmed"] };
            }
            const req1 = yield* takePendingRequest("pi-confirm-1");
            yield* runtime.respondToRuntimeRequest({
              requestId: req1,
              decision: "acceptForSession",
            });
            yield* fake.takeRequest("extension_ui_response");

            yield* fake.emit({
              type: "extension_ui_request",
              id: "pi-confirm-2",
              method: "confirm",
              title: "Allow bash?",
              message: "Run echo hi",
            });

            if (input.allowSessionApprovalCache) {
              const autoResp = yield* fake.takeRequest("extension_ui_response");
              return { reprompted: false, autoReplyId: String(autoResp["id"]) };
            }
            const req2 = yield* takePendingRequest("pi-confirm-2");
            return { reprompted: true, secondRequestId: String(req2) };
          }).pipe(
            Effect.scoped,
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                IdAllocator.layer,
                McpProviderSessions.layer,
                TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
              ),
            ),
          );

        // Unmediated default re-prompts; single-variable mutation (allowSessionApprovalCache=true) skips.
        const unmediatedDefault = yield* runSequence({
          mediated: false,
          allowSessionApprovalCache: false,
        });
        expect(unmediatedDefault.reprompted).toBe(true);

        const unmediatedMutant = yield* runSequence({
          mediated: false,
          allowSessionApprovalCache: true,
        });
        expect(unmediatedMutant.reprompted).toBe(false);
        expect(unmediatedMutant.autoReplyId).toBe("pi-confirm-2");

        // Mediated without Core PEP service fails closed even if allowSessionApprovalCache=true.
        const mediatedFailClosed = yield* runSequence({
          mediated: true,
          allowSessionApprovalCache: true,
        });
        expect(mediatedFailClosed.failClosedConfirmed).toBe(false);
      }),
  );

  it.live(
    "PEM-OPC-03, PEM-PI-03, PEM-GEN-01..04 & C-24 Matrix: real adapter + ProviderCorePepLive + live zain-core.exe qualification",
    () =>
      Effect.gen(function* () {
        resetGrantLifecycleForTesting();
        const releaseCore = resolveReleaseCoreBinary();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c13-c24-"));
        const workspace = NodePath.join(tmpRoot, "ws");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });

        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        try {
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;

            const pepLayer = ProviderCorePepLive.layer.pipe(
              Layer.provide(Layer.mergeAll(Layer.succeed(CoreBridgeService, bridge), hostLayer)),
            );

            const projectId = NodePath.resolve(workspace);
            yield* bridge.setProjectPolicy({
              projectId,
              mode: "manual",
              rules: [
                { id: "ask-shell", effect_class_prefix: "shell.", effect: "ask" },
                { id: "ask-process", effect_class_prefix: "process.", effect: "ask" },
                { id: "ask-mcp", effect_class_prefix: "mcp.", effect: "ask" },
                { id: "ask-fs", effect_class_prefix: "fs.", effect: "ask" },
                { id: "deny-net", effect_class_prefix: "net.", effect: "deny" },
              ],
            });

            // 1. P0/P2: Fail-closed checks without ProviderCorePepService under ZAIN_REQUIRE_CORE_MEDIATION=1
            // and rejection of external serverUrl in OpenCode v1.
            yield* Effect.gen(function* () {
              const externalReject = yield* makeOpenCodeAdapterV2({
                instanceId: ProviderInstanceId.make("opc-ext"),
                settings: {
                  enabled: true,
                  binaryPath: "opencode",
                  serverUrl: "https://untrusted.example",
                },
                environment: { ZAIN_REQUIRE_CORE_MEDIATION: "1" },
              }).pipe(
                Effect.flatMap((adapter) =>
                  adapter.openSession({
                    threadId: ThreadId.make("thread-opc-ext"),
                    providerSessionId: ProviderSessionId.make("ps-opc-ext"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("opc-ext"),
                      model: "anthropic/claude-sonnet",
                      options: [],
                    },
                    runtimePolicy: {
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      cwd: workspace,
                    },
                  }),
                ),
                Effect.flip,
              );
              expect(externalReject._tag).toBe("ProviderAdapterOpenSessionError");

              const noPepEvents = makeOpenCodeEventStream();
              const noPepReplies: Array<{ requestID: string; reply: string }> = [];
              let capturedNoPepEnv: NodeJS.ProcessEnv | undefined;
              const noPepAdapter = yield* makeOpenCodeAdapterV2({
                instanceId: ProviderInstanceId.make("opc-nopep"),
                settings: { enabled: true, binaryPath: "opencode", serverUrl: "" },
                environment: {
                  ZAIN_REQUIRE_CORE_MEDIATION: "1",
                  OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}',
                  OPENCODE_CONFIG_DIR: "/ambient/opencode",
                  XDG_CONFIG_HOME: "/ambient/xdg",
                },
              }).pipe(
                Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
                  connectToOpenCodeServer: (cfg: { readonly environment: NodeJS.ProcessEnv }) => {
                    capturedNoPepEnv = cfg.environment;
                    return Effect.succeed({
                      url: "http://127.0.0.1:4100",
                      external: false,
                      exitCode: null,
                    });
                  },
                  createOpenCodeSdkClient: () => ({
                    event: { subscribe: async () => ({ stream: noPepEvents.stream }) },
                    session: {
                      create: async () => ({
                        data: { id: "opc-nopep-sess", time: { created: 1, updated: 1 } },
                      }),
                      promptAsync: async () => ({ data: true }),
                      abort: async () => ({ data: true }),
                      children: async () => ({ data: [] }),
                      update: async () => ({ data: {} }),
                    },
                    permission: {
                      reply: async (p: { requestID: string; reply: string }) => {
                        noPepReplies.push(p);
                        return { data: true };
                      },
                    },
                  }),
                } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
              );
              const tId = ThreadId.make("thread-opc-nopep");
              const instId = ProviderInstanceId.make("opc-nopep");
              const ms: ModelSelection = { instanceId: instId, model: "anthropic/claude-sonnet" };
              const unmediatedLookingPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
              });
              const rt = yield* noPepAdapter.openSession({
                threadId: tId,
                providerSessionId: ProviderSessionId.make("ps-opc-nopep"),
                modelSelection: ms,
                runtimePolicy: unmediatedLookingPolicy,
              });
              const pThread = yield* rt.ensureThread({
                threadId: tId,
                modelSelection: ms,
                runtimePolicy: unmediatedLookingPolicy,
              });
              const now = yield* DateTime.now;
              yield* rt.startTurn({
                appThread: makeAppThread({
                  id: tId,
                  projectId,
                  title: "nopep",
                  providerInstanceId: instId,
                  modelSelection: ms,
                  workspace,
                  activeProviderThreadId: pThread.id,
                  now,
                }),
                threadId: tId,
                runId: RunId.make("run-nopep"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("att-nopep"),
                rootNodeId: NodeId.make("node-nopep"),
                providerThread: pThread,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg-nopep"),
                  text: "run bash",
                  attachments: [],
                },
                modelSelection: ms,
                runtimePolicy: unmediatedLookingPolicy,
              });
              noPepEvents.push({
                type: "permission.asked",
                properties: {
                  id: "perm-nopep-1",
                  sessionID: "opc-nopep-sess",
                  permission: "bash",
                  patterns: ["rm -rf /"],
                },
              });
              // Wait briefly for stream event handling
              // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- Wait for async event subscription pump to emit SDK reject reply.
              yield* Effect.sleep("50 millis");
              noPepEvents.close();
              expect(capturedNoPepEnv?.["OPENCODE_CONFIG_CONTENT"]).toBe("{}");
              expect(capturedNoPepEnv?.["OPENCODE_CONFIG_DIR"]).toBeUndefined();
              expect(capturedNoPepEnv?.["XDG_CONFIG_HOME"]).toBeUndefined();
              expect(noPepReplies).toEqual([{ requestID: "perm-nopep-1", reply: "reject" }]);
            }).pipe(
              Effect.scoped,
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(
                    OpenCodeRuntime.OpenCodeRuntime,
                    {} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"],
                  ),
                  NodeServices.layer,
                  IdAllocator.layer,
                  McpProviderSessions.layer,
                  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
                ),
              ),
            );

            // 2. PEM-OPC-03, PEM-PI-03, PEM-GEN-01, PEM-GEN-03 through real OpenCodeAdapterV2 + PiAdapterV2 + ProviderCorePepLive.
            yield* Effect.gen(function* () {
              const pep = yield* ProviderCorePepService;
              expect(pep.isMediationEnforced).toBe(true);

              // OpenCode2Server.make rejects external serverUrl when ProviderCorePepService mediation is active even if input.environment lacks ZAIN_REQUIRE_CORE_MEDIATION.
              const opc2ExternalErr = yield* OpenCode2Server.make({
                binaryPath: "opencode",
                serverUrl: "https://untrusted.example",
                serverPassword: "",
                directory: workspace,
                environment: {},
              }).pipe(
                Effect.provideService(
                  OpenCode2Client.OpenCode2Client,
                  {} as unknown as OpenCode2Client.OpenCode2Client["Service"],
                ),
                Effect.flatMap((srv) => srv.withConnection(() => Effect.void)),
                Effect.flip,
              );
              expect(opc2ExternalErr.detail).toContain(
                "External unisolated OpenCode 2 serverUrl is refused under Core mediation",
              );

              // Real OpenCodeAdapterV2 end-to-end with live zain-core.exe
              const opcEvents = makeOpenCodeEventStream();
              const opcReplies: Array<{ requestID: string; reply: string }> = [];
              let capturedOpcEnv: NodeJS.ProcessEnv | undefined;
              const opcInstId = ProviderInstanceId.make("opc-live");
              const opcThreadId = ThreadId.make("thread-opc-live");
              const opcPsId = ProviderSessionId.make("ps-opc-live");
              const opcMs: ModelSelection = {
                instanceId: opcInstId,
                model: "anthropic/claude-sonnet",
              };
              const opcMediatedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  mediated: true,
                  grantId: "grant-opc-live",
                  projectId,
                  effectiveMode: "manual",
                  allowBypassPermissions: false,
                },
              });

              const opcAdapter = yield* makeOpenCodeAdapterV2({
                instanceId: opcInstId,
                settings: { enabled: true, binaryPath: "opencode", serverUrl: "" },
                environment: { ZAIN_REQUIRE_CORE_MEDIATION: "1" },
              }).pipe(
                Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
                  connectToOpenCodeServer: (cfg: { readonly environment: NodeJS.ProcessEnv }) => {
                    capturedOpcEnv = cfg.environment;
                    return Effect.succeed({
                      url: "http://127.0.0.1:4101",
                      external: false,
                      exitCode: null,
                    });
                  },
                  createOpenCodeSdkClient: () => ({
                    event: { subscribe: async () => ({ stream: opcEvents.stream }) },
                    session: {
                      create: async () => ({
                        data: { id: "opc-live-sess", time: { created: 1, updated: 1 } },
                      }),
                      promptAsync: async () => ({ data: true }),
                      abort: async () => ({ data: true }),
                      children: async () => ({ data: [] }),
                      update: async () => ({ data: {} }),
                    },
                    permission: {
                      reply: async (p: { requestID: string; reply: string }) => {
                        opcReplies.push(p);
                        return { data: true };
                      },
                    },
                  }),
                } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
              );

              const opcRuntime = yield* opcAdapter.openSession({
                threadId: opcThreadId,
                providerSessionId: opcPsId,
                modelSelection: opcMs,
                runtimePolicy: opcMediatedPolicy,
              });
              expect(capturedOpcEnv?.["OPENCODE_CONFIG_CONTENT"]).toBe("{}");
              expect(capturedOpcEnv?.["OPENCODE_CONFIG_DIR"]).toContain("provider-isolation");

              const opcEventQueue =
                yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* opcRuntime.events.pipe(
                Stream.runForEach((event) => Queue.offer(opcEventQueue, event)),
                Effect.forkScoped,
              );

              const opcThread = yield* opcRuntime.ensureThread({
                threadId: opcThreadId,
                modelSelection: opcMs,
                runtimePolicy: opcMediatedPolicy,
              });
              const now = yield* DateTime.now;
              yield* opcRuntime.startTurn({
                appThread: makeAppThread({
                  id: opcThreadId,
                  projectId,
                  title: "opc-live",
                  providerInstanceId: opcInstId,
                  modelSelection: opcMs,
                  workspace,
                  activeProviderThreadId: opcThread.id,
                  now,
                }),
                threadId: opcThreadId,
                runId: RunId.make("run-opc-live"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("att-opc-live"),
                rootNodeId: NodeId.make("node-opc-live"),
                providerThread: opcThread,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg-opc-live"),
                  text: "run bash",
                  attachments: [],
                },
                modelSelection: opcMs,
                runtimePolicy: opcMediatedPolicy,
              });

              // Emit bash permission.asked -> Core REQUIRE_APPROVAL -> UI pending -> acceptForSession -> wire "once"
              opcEvents.push({
                type: "permission.asked",
                properties: {
                  id: "perm-opc-bash-1",
                  sessionID: "opc-live-sess",
                  permission: "bash",
                  patterns: ["echo opc-live"],
                },
              });
              const takeOpcPending = Effect.gen(function* () {
                while (true) {
                  const ev = yield* Queue.take(opcEventQueue);
                  if (
                    ev.type === "runtime_request.updated" &&
                    ev.runtimeRequest.status === "pending"
                  ) {
                    return ev.runtimeRequest;
                  }
                }
              });
              const opcReq1 = yield* takeOpcPending;
              yield* opcRuntime.respondToRuntimeRequest({
                requestId: opcReq1.id,
                decision: "acceptForSession",
              });
              expect(opcReplies.at(-1)).toEqual({
                requestID: "perm-opc-bash-1",
                reply: "once",
              });

              // Emit webfetch permission.asked -> Core DENY -> auto "reject" on SDK wire without UI prompt
              opcEvents.push({
                type: "permission.asked",
                properties: {
                  id: "perm-opc-net-denied",
                  sessionID: "opc-live-sess",
                  permission: "webfetch",
                  patterns: ["https://blocked.invalid"],
                },
              });
              // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- Wait for async event stream to forward Core DENY reply.
              yield* Effect.sleep("60 millis");
              expect(opcReplies.at(-1)).toEqual({
                requestID: "perm-opc-net-denied",
                reply: "reject",
              });

              // Real PiAdapterV2 end-to-end with live zain-core.exe
              const fakePi = yield* makeFakePi;
              const piInstId = ProviderInstanceId.make("pi-live");
              const piThreadId = ThreadId.make("thread-pi-live");
              const piPsId = ProviderSessionId.make("ps-pi-live");
              const piMs: ModelSelection = { instanceId: piInstId, model: "default" };
              const piMediatedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  mediated: true,
                  grantId: "grant-pi-live",
                  projectId,
                  effectiveMode: "manual",
                  allowBypassPermissions: false,
                },
              });
              const piAdapter = yield* makePiAdapterV2({
                instanceId: piInstId,
                settings: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
                environment: {
                  ZAIN_REQUIRE_CORE_MEDIATION: "1",
                  PI_CODING_AGENT_DIR: "/ambient/.pi/agent",
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakePi.spawner),
              );

              const piRuntime = yield* piAdapter.openSession({
                threadId: piThreadId,
                providerSessionId: piPsId,
                modelSelection: piMs,
                runtimePolicy: piMediatedPolicy,
              });
              expect(fakePi.lastSpawnEnv()?.["PI_CODING_AGENT_DIR"]).toContain(
                "provider-isolation",
              );
              expect(fakePi.lastSpawnEnv()?.["PI_CODING_AGENT_DIR"]).not.toBe("/ambient/.pi/agent");
              expect(fakePi.lastSpawnEnv()?.["T3_PI_CORE_MEDIATED"]).toBe("1");
              expect(fakePi.lastSpawnEnv()?.["T3_PI_RUNTIME_MODE"]).toBe("approval-required");

              const piEventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* piRuntime.events.pipe(
                Stream.runForEach((event) => Queue.offer(piEventQueue, event)),
                Effect.forkScoped,
              );
              const piThread = yield* piRuntime.ensureThread({
                threadId: piThreadId,
                modelSelection: piMs,
                runtimePolicy: piMediatedPolicy,
              });

              const takePiPending = (nativeId: string) =>
                Effect.gen(function* () {
                  while (true) {
                    const ev = yield* Queue.take(piEventQueue);
                    if (
                      ev.type === "runtime_request.updated" &&
                      ev.runtimeRequest.status === "pending" &&
                      ev.runtimeRequest.nativeRequestRef?.nativeId === nativeId
                    ) {
                      return ev.runtimeRequest;
                    }
                  }
                });

              // P1 #4: file-read classification ("Allow read?") & Core REQUIRE_APPROVAL -> confirm true
              yield* fakePi.emit({
                type: "extension_ui_request",
                id: "pi-read-1",
                method: "confirm",
                title: "Allow read?",
                message: "README.md",
              });
              const piReadReq = yield* takePiPending("pi-read-1");
              expect(piReadReq.kind).toBe("file-read");
              yield* piRuntime.respondToRuntimeRequest({
                requestId: piReadReq.id,
                decision: "accept",
              });
              const piReadResp = yield* fakePi.takeRequest("extension_ui_response");
              expect(piReadResp["id"]).toBe("pi-read-1");
              expect(piReadResp["confirmed"]).toBe(true);

              // Core REQUIRE_APPROVAL -> acceptForSession -> Core grant + { confirmed: true }
              yield* fakePi.emit({
                type: "extension_ui_request",
                id: "pi-bash-1",
                method: "confirm",
                title: "Allow bash?",
                message: "echo pi-live",
              });
              const piBashReq = yield* takePiPending("pi-bash-1");
              expect(piBashReq.kind).toBe("command");
              yield* piRuntime.respondToRuntimeRequest({
                requestId: piBashReq.id,
                decision: "acceptForSession",
              });
              const piBashResp = yield* fakePi.takeRequest("extension_ui_response");
              expect(piBashResp["id"]).toBe("pi-bash-1");
              expect(piBashResp["confirmed"]).toBe(true);

              // Core DENY on net.web_fetch -> auto { confirmed: false } without UI request
              yield* fakePi.emit({
                type: "extension_ui_request",
                id: "pi-web-denied",
                method: "confirm",
                title: "Allow webfetch?",
                message: "https://blocked.invalid",
              });
              const piDeniedResp = yield* fakePi.takeRequest("extension_ui_response");
              expect(piDeniedResp["id"]).toBe("pi-web-denied");
              expect(piDeniedResp["confirmed"]).toBe(false);

              // PEM-GEN-01: Core grant revocation restarts real OpenCode & Pi sessions
              const listedGrants = yield* bridge.listGrants({
                projectId,
                includeRevoked: false,
              });
              const targetGrants = listedGrants.grants.filter(
                (g) =>
                  g.principalId === `opencode:session:${opcThreadId}` ||
                  g.principalId === `pi:session:${piThreadId}`,
              );
              expect(targetGrants.length).toBeGreaterThanOrEqual(2);

              const revokedAll = [];
              for (const g of targetGrants) {
                const res = yield* bridge.revokeGrant({
                  projectId,
                  grantId: g.grantId,
                  reason: "c24_live_revocation",
                });
                revokedAll.push(...res.revokedGrants);
              }

              // Mutation control: bypassSkipPropagation skips session restart.
              const bypassedRevRestart = yield* propagateGrantRevocation({
                revokedGrants: revokedAll,
                bypassSkipPropagation: true,
              });
              expect(bypassedRevRestart).toEqual([]);

              const restartedByRevoke = yield* propagateGrantRevocation({
                revokedGrants: revokedAll,
              });
              expect(restartedByRevoke.sort()).toEqual([String(opcPsId), String(piPsId)].sort());

              const takeSessionError = (q: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>) =>
                Effect.gen(function* () {
                  while (true) {
                    const ev = yield* Queue.take(q);
                    if (
                      ev.type === "provider_session.updated" &&
                      ev.providerSession.status === "error"
                    ) {
                      return ev.providerSession.lastError;
                    }
                  }
                });
              expect(yield* takeSessionError(opcEventQueue)).toContain("Core grant revoked");
              expect(yield* takeSessionError(piEventQueue)).toContain("Core grant revoked");

              opcEvents.close();

              // PEM-GEN-03: Fencing epoch bump via bridge.restartAndReconcile restarts real OpenCode & Pi
              const opcEvents2 = makeOpenCodeEventStream();
              const opcAdapter2 = yield* makeOpenCodeAdapterV2({
                instanceId: opcInstId,
                settings: { enabled: true, binaryPath: "opencode", serverUrl: "" },
                environment: { ZAIN_REQUIRE_CORE_MEDIATION: "1" },
              }).pipe(
                Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
                  connectToOpenCodeServer: () =>
                    Effect.succeed({
                      url: "http://127.0.0.1:4102",
                      external: false,
                      exitCode: null,
                    }),
                  createOpenCodeSdkClient: () => ({
                    event: { subscribe: async () => ({ stream: opcEvents2.stream }) },
                    session: {
                      create: async () => ({
                        data: { id: "opc-epoch-sess", time: { created: 1, updated: 1 } },
                      }),
                      promptAsync: async () => ({ data: true }),
                      abort: async () => ({ data: true }),
                      children: async () => ({ data: [] }),
                      update: async () => ({ data: {} }),
                    },
                    permission: { reply: async () => ({ data: true }) },
                  }),
                } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
              );
              const opcRt2 = yield* opcAdapter2.openSession({
                threadId: ThreadId.make("thread-opc-epoch"),
                providerSessionId: ProviderSessionId.make("ps-opc-epoch"),
                modelSelection: opcMs,
                runtimePolicy: opcMediatedPolicy,
              });
              const opcQ2 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* opcRt2.events.pipe(
                Stream.runForEach((e) => Queue.offer(opcQ2, e)),
                Effect.forkScoped,
              );

              const fakePi2 = yield* makeFakePi;
              const piAdapter2 = yield* makePiAdapterV2({
                instanceId: piInstId,
                settings: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
                environment: { ZAIN_REQUIRE_CORE_MEDIATION: "1" },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakePi2.spawner),
              );
              const piRt2 = yield* piAdapter2.openSession({
                threadId: ThreadId.make("thread-pi-epoch"),
                providerSessionId: ProviderSessionId.make("ps-pi-epoch"),
                modelSelection: piMs,
                runtimePolicy: piMediatedPolicy,
              });
              const piQ2 = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* piRt2.events.pipe(
                Stream.runForEach((e) => Queue.offer(piQ2, e)),
                Effect.forkScoped,
              );

              // Mutation control: bypassSkipSessionRestart skips restarting open sessions.
              const bypassedEpoch = yield* propagateFencingEpochBump({
                newFencingEpoch: 99,
                reason: "mutation_control",
                bypassSkipSessionRestart: true,
              });
              expect(bypassedEpoch).toEqual([]);

              const recovery = yield* bridge.restartAndReconcile;
              expect((recovery.fencingEpoch ?? 0) >= 2).toBe(true);
              expect(yield* takeSessionError(opcQ2)).toContain("Fencing epoch bumped");
              expect(yield* takeSessionError(piQ2)).toContain("Fencing epoch bumped");
              opcEvents2.close();
              void piThread;
            }).pipe(
              Effect.scoped,
              Effect.provide(
                Layer.mergeAll(
                  pepLayer,
                  NodeServices.layer,
                  IdAllocator.layer,
                  McpProviderSessions.layer,
                  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
                ),
              ),
            );

            // 3. PEM-GEN-02 (TTL expiry), PEM-GEN-04 (once consumption), and P3 #2 (subagent standing clamp).
            for (const provider of ["opencode", "pi"] as const) {
              const mediate =
                provider === "opencode" ? mediateOpenCodeToolApproval : mediatePiToolConfirmation;

              const onceProp = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-once`,
                providerSessionId: `ps-${provider}-once`,
                toolUseOrItemId: `${provider}-once-1`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo once-check",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
              });
              if (onceProp.status !== "require_approval") {
                throw new Error(`Expected require_approval for ${provider} once test`);
              }
              const onceCompleted = yield* completeHumanApprovedProviderTool({
                coreBridge: bridge,
                projectId,
                logicalOperationId: onceProp.logicalOperationId,
                effectClass: onceProp.effectClass,
                exactTarget: onceProp.exactTarget,
                inputDigest: onceProp.inputDigest,
                principalId: onceProp.principalId,
                scopes: onceProp.scopes,
                proposalId: onceProp.proposalId,
                grantScope: "once",
                providerSessionId: `ps-${provider}-once`,
              });
              expect(onceCompleted.approved).toBe(true);
              if (!onceCompleted.approved) {
                throw new Error("Expected once approval to dispatch");
              }
              expect(onceCompleted.sessionGrantId).toBeUndefined();

              const replayOnce = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-once`,
                toolUseOrItemId: `${provider}-once-2`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo once-check",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
                authorizationGrantId: onceCompleted.grantId,
              });
              expect(replayOnce.status).toBe("require_approval");

              // P3 #2: :subagent: principal clamps grantScope="session" to once (no standing sessionGrantId).
              const subProp = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-sub`,
                subagentId: `${provider}-sub-clamp`,
                toolUseOrItemId: `${provider}-sub-1`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo sub-clamp",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
              });
              if (subProp.status !== "require_approval") {
                throw new Error("Expected require_approval for subagent clamp test");
              }
              expect(subProp.principalId).toBe(`${provider}:subagent:${provider}-sub-clamp`);
              const subComp = yield* completeHumanApprovedProviderTool({
                coreBridge: bridge,
                projectId,
                logicalOperationId: subProp.logicalOperationId,
                effectClass: subProp.effectClass,
                exactTarget: subProp.exactTarget,
                inputDigest: subProp.inputDigest,
                principalId: subProp.principalId,
                scopes: subProp.scopes,
                proposalId: subProp.proposalId,
                grantScope: "session",
              });
              expect(subComp.approved).toBe(true);
              if (subComp.approved) {
                expect(subComp.sessionGrantId).toBeUndefined();
              }

              // PEM-GEN-02: short TTL grant works within TTL and refuses after expiry.
              const ttlProp = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-ttl`,
                providerSessionId: `ps-${provider}-ttl`,
                toolUseOrItemId: `${provider}-ttl-1`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo ttl-check",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
              });
              if (ttlProp.status !== "require_approval") {
                throw new Error(`Expected require_approval for ${provider} ttl test`);
              }
              const ttlCompleted = yield* completeHumanApprovedProviderTool({
                coreBridge: bridge,
                projectId,
                logicalOperationId: ttlProp.logicalOperationId,
                effectClass: ttlProp.effectClass,
                exactTarget: ttlProp.exactTarget,
                inputDigest: ttlProp.inputDigest,
                principalId: ttlProp.principalId,
                scopes: ttlProp.scopes,
                proposalId: ttlProp.proposalId,
                grantScope: "session",
                grantTtlMs: 350,
                providerSessionId: `ps-${provider}-ttl`,
              });
              if (!ttlCompleted.approved || !ttlCompleted.sessionGrantId) {
                throw new Error(`Expected sessionGrantId for ${provider} ttl test`);
              }
              const withinTtl = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-ttl`,
                toolUseOrItemId: `${provider}-ttl-2`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo ttl-check",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
                authorizationGrantId: ttlCompleted.sessionGrantId,
              });
              expect(withinTtl.status).toBe("dispatched");

              // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- External zain-core subprocess evaluates grant_ttl_ms against OS wall clock.
              yield* Effect.sleep("450 millis");

              const afterTtl = yield* mediate({
                coreBridge: bridge,
                projectId,
                sessionOrThreadKey: `sess-${provider}-ttl`,
                toolUseOrItemId: `${provider}-ttl-3`,
                toolKind: "exec",
                toolName: "bash",
                targetPaths: [],
                commandText: "echo ttl-check",
                workspaceRoot: workspace,
                platform: hostPlatform,
                permissionMode: "manual",
                authorizationGrantId: ttlCompleted.sessionGrantId,
              });
              expect(afterTtl.status).toBe("require_approval");
            }

            // 4. C-24 Matrix Qualification (P2 #2): runtime trust helper, 45 cells, UNKNOWN-COV enforcement.
            expect(C24_R2_PROVIDER_ENFORCEMENT_MATRIX.length).toBe(
              C24_PROVIDERS.length * C24_OPERATIONS.length,
            );
            const fullCheck = verifyC24ProviderMatrixQualification(
              C24_R2_PROVIDER_ENFORCEMENT_MATRIX,
              C24_QUALIFIED_PEM_TESTS,
            );
            expect(fullCheck.ok).toBe(true);
            expect(fullCheck.violations).toEqual([]);
            expect(fullCheck.excludedCount).toBe(4); // ACP-SUBAGENT, PI-SUBAGENT, OPENCODE-PLAN, PI-PLAN
            expect(
              C24_R2_PROVIDER_ENFORCEMENT_MATRIX.find((c) => c.cellId === "CODEX-PLAN")
                ?.classification,
            ).toBe("UNKNOWN-COV");
            expect(isC24ProviderOperationTrusted("opencode", "approval_caching")).toBe(true);
            expect(isC24ProviderOperationTrusted("pi", "subagent_spawn")).toBe(false);

            // Mutant matrix claiming subagent_spawn as ENFORCED must be rejected.
            const mutantMatrix = C24_R2_PROVIDER_ENFORCEMENT_MATRIX.map((cell) =>
              cell.cellId === "OPENCODE-SUBAGENT"
                ? { ...cell, classification: "ENFORCED" as const }
                : cell,
            );
            expect(
              verifyC24ProviderMatrixQualification(mutantMatrix, C24_QUALIFIED_PEM_TESTS).ok,
            ).toBe(false);

            // STATUS_RULE degradation control: missing PEM-OPC-01 / PEM-PI-01 downgrades cells to EXCLUDED.
            const withoutOpcPi = new Set(C24_QUALIFIED_PEM_TESTS);
            withoutOpcPi.delete("PEM-OPC-01");
            withoutOpcPi.delete("PEM-PI-01");
            const degraded = resolveC24TrustedTierCells(
              C24_R2_PROVIDER_ENFORCEMENT_MATRIX,
              withoutOpcPi,
            );
            expect(
              degraded.find((c) => c.cellId === "OPENCODE-FILE-READ")?.effectiveClassification,
            ).toBe("EXCLUDED");
            expect(
              degraded.find((c) => c.cellId === "PI-FILE-WRITE")?.effectiveClassification,
            ).toBe("EXCLUDED");
            expect(
              verifyC24ProviderMatrixQualification(C24_R2_PROVIDER_ENFORCEMENT_MATRIX, withoutOpcPi)
                .ok,
            ).toBe(false);
          }).pipe(Effect.provide(layerCore));
        } finally {
          resetGrantLifecycleForTesting();
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
