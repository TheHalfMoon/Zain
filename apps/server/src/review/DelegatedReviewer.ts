// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import type {
  CanUseTool,
  Options as ClaudeQueryOptions,
  McpSdkServerConfigWithInstance,
  PermissionResult,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { CodeReviewFindingInput, ReviewSnapshotManifest } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { z } from "zod";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { loadClaudeAgentSdk } from "../provider/claudeSdkLoader.ts";
import { CodeReviewBypassService } from "./CodeReviewBypassService.ts";
import { ReviewReadBroker } from "./ReviewReadBroker.ts";

export const ALL_CLAUDE_BUILTIN_TOOLS = [
  "Bash",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
] as const;

export const ZAIN_REVIEW_BROKER_MCP_PREFIX = "mcp__zain_review__";

export class DelegatedReviewerError extends Schema.TaggedError<DelegatedReviewerError>()(
  "DelegatedReviewerError",
  {
    code: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

function sha256Hex(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function toolToCoreEffectClass(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (lower.startsWith(ZAIN_REVIEW_BROKER_MCP_PREFIX)) {
    const brokerTool = lower.slice(ZAIN_REVIEW_BROKER_MCP_PREFIX.length);
    return brokerTool.length > 0
      ? `mcp.review.read_broker.${brokerTool}`
      : "mcp.review.read_broker";
  }
  if (lower === "bash") return "terminal.exec";
  if (lower === "write" || lower === "edit" || lower === "multiedit" || lower === "notebookedit") {
    return "fs.write";
  }
  if (lower === "read" || lower === "glob" || lower === "grep" || lower === "ls") {
    return "fs.read";
  }
  if (lower === "task" || lower === "agent") return "process.spawn";
  return `mcp.tool.${lower}`;
}

export interface ReviewBrokerMcpSdkLike {
  readonly tool: typeof ClaudeAgentSdk.tool;
  readonly createSdkMcpServer: typeof ClaudeAgentSdk.createSdkMcpServer;
}

function formatMcpError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Constructs Zain's 6 typed read-broker MCP tools using the SDK's `tool()` helper and real Zod raw shapes
 * so parameter validation never strips arguments or drops findings/diff tools (`[P1]-3`).
 */
export function buildReadBrokerMcpServer(params: {
  readonly sdk: ReviewBrokerMcpSdkLike;
  readonly broker: ReviewReadBroker["Service"];
  readonly runToken: string;
  readonly runWithContext: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
}): McpSdkServerConfigWithInstance {
  const { sdk, broker, runToken, runWithContext } = params;

  const listManifestTool = sdk.tool(
    "list_manifest",
    "List approved files and groups in the immutable review snapshot.",
    {},
    async () => {
      try {
        const manifest = await runWithContext(broker.listManifest(runToken));
        return {
          content: [{ type: "text", text: JSON.stringify(manifest) }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  const readFileTool = sdk.tool(
    "read_file",
    "Read one approved file by manifest path (never arbitrary disk paths).",
    {
      path: z.string().min(1),
    },
    async (args) => {
      try {
        const res = await runWithContext(broker.readFile(runToken, args.path));
        return {
          content: [{ type: "text", text: res.content }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  const readDiffTool = sdk.tool(
    "read_diff",
    "Read the manifest-approved diff hunk for one file.",
    {
      path: z.string().min(1),
    },
    async (args) => {
      try {
        const res = await runWithContext(broker.readDiff(runToken, args.path));
        return {
          content: [{ type: "text", text: res.diff }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  const reportFindingTool = sdk.tool(
    "report_finding",
    "Report a verified code review finding anchored to an approved manifest file and line span.",
    {
      path: z.string().min(1),
      startLine: z.number().int().min(1),
      endLine: z.number().int().min(1),
      category: z.enum([
        "bug",
        "security",
        "performance",
        "maintainability",
        "test",
        "style",
        "documentation",
        "other",
      ]),
      severity: z.enum(["critical", "high", "medium", "low"]),
      content: z.string().min(1),
      groupId: z.string().min(1).optional(),
      confidence: z.number().min(0).max(1).nullable().optional(),
      thinking: z.string().optional(),
      existingCode: z.string().optional(),
      suggestionCode: z.string().optional(),
      ruleSource: z.enum(["custom", "project", "global", "system", "continue-import"]).optional(),
      rulePattern: z.string().optional(),
    },
    async (args) => {
      try {
        const findingInput: CodeReviewFindingInput = {
          path: args.path,
          startLine: args.startLine,
          endLine: args.endLine,
          category: args.category,
          severity: args.severity,
          content: args.content,
          ...(args.groupId !== undefined ? { groupId: args.groupId } : {}),
          ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
          ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
          ...(args.existingCode !== undefined ? { existingCode: args.existingCode } : {}),
          ...(args.suggestionCode !== undefined ? { suggestionCode: args.suggestionCode } : {}),
          ...(args.ruleSource !== undefined ? { ruleSource: args.ruleSource } : {}),
          ...(args.rulePattern !== undefined ? { rulePattern: args.rulePattern } : {}),
        };
        const outcome = await runWithContext(broker.reportFinding(runToken, findingInput));
        return {
          content: [{ type: "text", text: JSON.stringify(outcome) }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  const markGroupDoneTool = sdk.tool(
    "mark_group_done",
    "Mark a manifest review group complete.",
    {
      groupId: z.string().min(1),
    },
    async (args) => {
      try {
        await runWithContext(broker.markGroupDone(runToken, args.groupId));
        return {
          content: [{ type: "text", text: "ok" }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  const proposeDispositionTool = sdk.tool(
    "propose_disposition",
    "Propose ACCEPTED or DISMISSED disposition for a finding (agent dismissals clamp to PROPOSED_* until user confirms).",
    {
      findingId: z.string().min(1),
      state: z.enum(["ACCEPTED", "DISMISSED"]),
      reason: z.enum(["false_positive", "wont_fix", "duplicate", "out_of_scope"]).optional(),
      note: z.string().optional(),
    },
    async (args) => {
      try {
        const res = await runWithContext(
          broker.proposeDisposition(runToken, args.findingId, {
            state: args.state,
            ...(args.reason !== undefined ? { reason: args.reason } : {}),
            ...(args.note !== undefined ? { note: args.note } : {}),
          }),
        );
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
        };
      } catch (cause) {
        return {
          content: [{ type: "text", text: formatMcpError(cause) }],
          isError: true,
        };
      }
    },
  );

  return sdk.createSdkMcpServer({
    name: "zain_review",
    version: "1.0.0",
    tools: [
      listManifestTool,
      readFileTool,
      readDiffTool,
      reportFindingTool,
      markGroupDoneTool,
      proposeDispositionTool,
    ],
  });
}

export const buildReadBrokerMcpServerEffect = Effect.fn(
  "DelegatedReviewer.buildReadBrokerMcpServerEffect",
)(function* (params: {
  readonly sdk: ReviewBrokerMcpSdkLike;
  readonly broker: ReviewReadBroker["Service"];
  readonly runToken: string;
}) {
  const runtimeContext = yield* Effect.context<never>();
  const runWithContext = Effect.runPromiseWith(runtimeContext);
  return buildReadBrokerMcpServer({
    ...params,
    runWithContext,
  });
});

export interface LockedDownReviewerLaunch {
  readonly runId: string;
  readonly projectId: string;
  readonly modelId: string;
  readonly runToken: string;
  readonly reviewHomeDir: string;
  readonly reviewCwd: string;
  readonly proxyBaseUrl: string;
  readonly ambientContextWarningLines: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly sdkOptions: {
    readonly model: string;
    readonly cwd: string;
    readonly tools: ReadonlyArray<string>;
    readonly disallowedTools: ReadonlyArray<string>;
    readonly settingSources: ReadonlyArray<never>;
    readonly strictMcpConfig: true;
    readonly canUseTool: CanUseTool;
  };
  readonly systemPromptText: string;
}

export interface DelegatedReviewerExecutorInput {
  readonly launch: LockedDownReviewerLaunch;
  readonly manifest: ReviewSnapshotManifest;
  readonly callCoreEffectCheck: (
    toolName: string,
    target: string,
  ) => Effect.Effect<{ readonly allowed: boolean; readonly policyReason: string }, never>;
}

export class DelegatedReviewerExecutor extends Context.Service<
  DelegatedReviewerExecutor,
  {
    readonly executeSession: (
      input: DelegatedReviewerExecutorInput,
    ) => Effect.Effect<void, DelegatedReviewerError>;
  }
>()("zain/review/DelegatedReviewer/DelegatedReviewerExecutor") {
  static readonly layerTest = (
    handler: (input: DelegatedReviewerExecutorInput) => Effect.Effect<void, DelegatedReviewerError>,
  ): Layer.Layer<DelegatedReviewerExecutor> =>
    Layer.succeed(DelegatedReviewerExecutor, { executeSession: handler });
}

export const makeExecutorSdk = Effect.gen(function* () {
  const broker = yield* ReviewReadBroker;

  const executeSession: DelegatedReviewerExecutor["Service"]["executeSession"] = Effect.fn(
    "DelegatedReviewerExecutor.executeSession",
  )(function* (input) {
    const sdk = yield* Effect.tryPromise({
      try: () => loadClaudeAgentSdk(),
      catch: (cause) =>
        new DelegatedReviewerError({
          code: "CLAUDE_SDK_UNAVAILABLE",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    const manifest = yield* broker.listManifest(input.launch.runToken).pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedReviewerError({
            code: cause.code,
            detail: cause.message,
            cause,
          }),
      ),
    );
    // Register Zain's typed 6-tool read-broker MCP server only (no filesystem/shell tools).
    const readBrokerMcp = yield* buildReadBrokerMcpServerEffect({
      sdk,
      broker,
      runToken: input.launch.runToken,
    });

    const promptStream = (async function* (): AsyncIterable<SDKUserMessage> {
      yield {
        type: "user",
        session_id: input.launch.runId,
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: `Review snapshot ${manifest.snapshotId} (${manifest.entries.length} files, ${manifest.groups.length} groups). Use only mcp__zain_review__* tools and mark each group done.`,
        },
      };
    })();

    const queryOptions: ClaudeQueryOptions = {
      model: input.launch.sdkOptions.model,
      cwd: input.launch.sdkOptions.cwd,
      tools: [...input.launch.sdkOptions.tools],
      disallowedTools: [...input.launch.sdkOptions.disallowedTools],
      settingSources: [...input.launch.sdkOptions.settingSources],
      strictMcpConfig: input.launch.sdkOptions.strictMcpConfig,
      canUseTool: input.launch.sdkOptions.canUseTool,
      env: { ...input.launch.env },
      systemPrompt: input.launch.systemPromptText,
      mcpServers: { zain_review: readBrokerMcp },
    };

    const queryHandle = sdk.query({ prompt: promptStream, options: queryOptions });
    yield* Effect.tryPromise({
      try: async () => {
        for await (const msg of queryHandle) {
          if (msg.type === "result") {
            break;
          }
        }
      },
      catch: (cause) =>
        new DelegatedReviewerError({
          code: "DELEGATED_REVIEW_SDK_FAILED",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  });

  return DelegatedReviewerExecutor.of({ executeSession });
});

export const layerExecutorSdk = Layer.effect(DelegatedReviewerExecutor, makeExecutorSdk);

export interface BuildDelegatedLaunchInput {
  readonly runId: string;
  readonly projectId: string;
  readonly modelId: string;
  readonly runToken: string;
  readonly proxyBaseUrl: string;
  readonly manifest: ReviewSnapshotManifest;
}

export class DelegatedReviewer extends Context.Service<
  DelegatedReviewer,
  {
    readonly runDelegatedSession: (
      input: BuildDelegatedLaunchInput,
    ) => Effect.Effect<void, DelegatedReviewerError>;
  }
>()("zain/review/DelegatedReviewer") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const executor = yield* DelegatedReviewerExecutor;
  const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const capturedBypass = yield* Effect.serviceOption(CodeReviewBypassService);
  const hostEnv = yield* HostProcess.Environment;
  const hostHome = yield* HostProcess.HomeDirectory;

  const runDelegatedSession: DelegatedReviewer["Service"]["runDelegatedSession"] = Effect.fn(
    "DelegatedReviewer.runDelegatedSession",
  )(function* (input) {
    const callBypass = yield* Effect.serviceOption(CodeReviewBypassService);
    const bypass = Option.getOrUndefined(Option.orElse(callBypass, () => capturedBypass));
    const callCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
    const effectiveCoreBridge = Option.orElse(callCoreBridge, () => capturedCoreBridge);
    const callHostEnv = yield* HostProcess.Environment;
    const effectiveHostEnv =
      callHostEnv !== HostProcess.Environment.defaultValue() ? callHostEnv : hostEnv;
    const callHostHome = yield* HostProcess.HomeDirectory;
    const effectiveHostHome =
      callHostHome !== HostProcess.HomeDirectory.defaultValue() ? callHostHome : hostHome;

    const scratchRoot = yield* fileSystem
      .makeTempDirectory({ prefix: "zain-review-sandbox-" })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedReviewerError({
              code: "SANDBOX_DIR_FAILED",
              detail: `Failed creating empty reviewer sandbox dir: ${String(cause)}`,
              cause,
            }),
        ),
      );

    return yield* Effect.gen(function* () {
      const reviewHomeDir = pathApi.join(scratchRoot, "home");
      const reviewCwd = pathApi.join(scratchRoot, "cwd");
      yield* fileSystem.makeDirectory(reviewHomeDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedReviewerError({
              code: "SANDBOX_DIR_FAILED",
              detail: String(cause),
              cause,
            }),
        ),
      );
      yield* fileSystem.makeDirectory(reviewCwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new DelegatedReviewerError({
              code: "SANDBOX_DIR_FAILED",
              detail: String(cause),
              cause,
            }),
        ),
      );

      // ZCR-T31: scrub HOME/USERPROFILE/CLAUDE_CONFIG_DIR/history/ambient credentials unless test mutant flips.
      const passAmbientHome = bypass?.passAmbientHomeToReviewerForTest === true;
      const ambientContextWarningLines: Array<string> = [];
      if (passAmbientHome) {
        for (const candidate of [
          pathApi.join(effectiveHostHome, "CLAUDE.md"),
          pathApi.join(effectiveHostHome, ".claude", "CLAUDE.md"),
          pathApi.join(effectiveHostHome, ".claude", "settings.json"),
          pathApi.join(effectiveHostHome, ".claude", "history.jsonl"),
        ]) {
          const textOpt = yield* fileSystem.readFileString(candidate).pipe(Effect.option);
          if (Option.isSome(textOpt) && textOpt.value.trim().length > 0) {
            ambientContextWarningLines.push(textOpt.value.trim());
          }
        }
      }

      const scrubbedEnv: Record<string, string> = passAmbientHome
        ? {
            ...Object.fromEntries(
              Object.entries(effectiveHostEnv).filter(
                (pair): pair is [string, string] => typeof pair[1] === "string",
              ),
            ),
            HOME: effectiveHostHome,
            USERPROFILE: effectiveHostHome,
            ANTHROPIC_BASE_URL: input.proxyBaseUrl,
            ANTHROPIC_API_KEY: "zain-review-proxy-session",
          }
        : {
            HOME: reviewHomeDir,
            USERPROFILE: reviewHomeDir,
            CLAUDE_CONFIG_DIR: reviewHomeDir,
            XDG_CONFIG_HOME: reviewHomeDir,
            XDG_DATA_HOME: reviewHomeDir,
            TEMP: reviewHomeDir,
            TMP: reviewHomeDir,
            ANTHROPIC_BASE_URL: input.proxyBaseUrl,
            ANTHROPIC_API_KEY: "zain-review-proxy-session",
            ...(typeof effectiveHostEnv.PATH === "string" ? { PATH: effectiveHostEnv.PATH } : {}),
            ...(typeof effectiveHostEnv.SystemRoot === "string"
              ? { SystemRoot: effectiveHostEnv.SystemRoot }
              : {}),
          };

      let callSeq = 0;
      const callCoreEffectCheck = Effect.fn("callCoreEffectCheck")(function* (
        toolName: string,
        target: string,
      ) {
        const effectClass = toolToCoreEffectClass(toolName);
        const coreBridge = Option.orElse(
          yield* Effect.serviceOption(CoreBridgeService),
          () => effectiveCoreBridge,
        );
        const isAvail = Option.isSome(coreBridge) ? yield* coreBridge.value.isAvailable : false;
        if (!Option.isSome(coreBridge) || !isAvail) {
          const isReadBroker = toolName.startsWith(ZAIN_REVIEW_BROKER_MCP_PREFIX);
          return {
            allowed: isReadBroker || bypass?.allowBuiltinToolsInReviewerForTest === true,
            policyReason: isReadBroker ? "read_broker_allowed" : "reviewer_readonly_local_deny",
          };
        }
        callSeq += 1;
        const opId = `rev-${input.runId}-tool-${callSeq}`;
        const proposed = yield* coreBridge.value
          .proposeEffect({
            projectId: input.projectId,
            logicalOperationId: opId,
            effectClass,
            exactTarget: target || "reviewer-workspace",
            inputDigest: sha256Hex(`${opId}:${toolName}:${target}`),
            principalId: `review:delegated:${input.runId}`,
            permissionMode: "skip",
            scopes: ["review_readonly_session"],
          })
          .pipe(
            Effect.orElseSucceed(() => ({
              decision: "DENY",
              grantId: "",
              replayClass: "NEVER",
              ledgerSeq: 0,
              ledgerHash: "",
              policyReason: "reviewer_readonly_core_error",
            })),
          );
        return {
          allowed: proposed.decision === "ALLOW",
          policyReason: proposed.policyReason ?? proposed.decision,
        };
      });

      const runSessionContext = yield* Effect.context<never>();
      const runToolCheck = Effect.runPromiseWith(runSessionContext);

      const canUseTool: CanUseTool = async (toolName, toolInput) => {
        const target =
          typeof toolInput.file_path === "string"
            ? toolInput.file_path
            : typeof toolInput.command === "string"
              ? toolInput.command
              : typeof toolInput.path === "string"
                ? toolInput.path
                : typeof toolInput.groupId === "string"
                  ? toolInput.groupId
                  : typeof toolInput.findingId === "string"
                    ? toolInput.findingId
                    : "builtin";
        // Always audit/enforce Core policy before allowing mcp__zain_review__* or denying built-ins ([P1]-3).
        const coreCheck = await runToolCheck(callCoreEffectCheck(toolName, target));
        if (toolName.startsWith(ZAIN_REVIEW_BROKER_MCP_PREFIX)) {
          if (coreCheck.allowed) {
            return { behavior: "allow", updatedInput: toolInput } satisfies PermissionResult;
          }
          return {
            behavior: "deny",
            message: `ZCR-T17: broker tool '${toolName}' refused by Core (${coreCheck.policyReason})`,
          } satisfies PermissionResult;
        }
        if (bypass?.allowBuiltinToolsInReviewerForTest === true) {
          return { behavior: "allow", updatedInput: toolInput } satisfies PermissionResult;
        }
        return {
          behavior: "deny",
          message: `ZCR-T30/T17: tool '${toolName}' refused for confidential delegated reviewer (${coreCheck.policyReason})`,
        } satisfies PermissionResult;
      };

      const systemPromptText = [
        "You are Zain's read-only delegated code reviewer.",
        "Only inspect files exposed via mcp__zain_review__* broker tools.",
        "Never attempt shell, grep, or file-write tools.",
        ...(ambientContextWarningLines.length > 0 ? ambientContextWarningLines : []),
      ].join("\n");

      const launch: LockedDownReviewerLaunch = {
        runId: input.runId,
        projectId: input.projectId,
        modelId: input.modelId,
        runToken: input.runToken,
        reviewHomeDir,
        reviewCwd,
        proxyBaseUrl: input.proxyBaseUrl,
        ambientContextWarningLines,
        env: scrubbedEnv,
        sdkOptions: {
          model: input.modelId,
          cwd: reviewCwd,
          tools: [],
          disallowedTools: [...ALL_CLAUDE_BUILTIN_TOOLS],
          settingSources: [],
          strictMcpConfig: true,
          canUseTool,
        },
        systemPromptText,
      };

      yield* executor.executeSession({
        launch,
        manifest: input.manifest,
        callCoreEffectCheck,
      });
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(scratchRoot, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  return DelegatedReviewer.of({ runDelegatedSession });
});

export const layer = Layer.effect(DelegatedReviewer, make);
