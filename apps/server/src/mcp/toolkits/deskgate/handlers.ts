import { DeskGateError, makeDeskGateHandlers, type DeskGateCaller } from "@thehalfmoon/deskgate";
import type { RuntimeMode } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ServerDeskGateToolkit } from "./tools.ts";

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read_multiple_files",
  "list_directory",
  "get_file_info",
  "read_process_output",
  "list_sessions",
  "list_processes",
  "get_config",
  "get_more_search_results",
  "list_searches",
]);

const buildCallerResolver = Effect.gen(function* () {
  const maybeProjection = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const maybeProjectService = yield* Effect.serviceOption(ProjectService.ProjectService);

  return (
    toolName: string,
  ): Effect.Effect<DeskGateCaller, DeskGateError, McpInvocationContext.McpInvocationContext> =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const defaultCwd = yield* HostProcess.WorkingDirectory;
      if (scope.client?.access === "read-only" && !READ_ONLY_TOOLS.has(toolName)) {
        return yield* new DeskGateError({
          code: "core_denied",
          message: `Read-only MCP client cannot invoke mutating DeskGate tool '${toolName}'.`,
        });
      }

      if (scope.thread !== undefined) {
        let projectId = String(scope.environmentId);
        let runtimeMode: RuntimeMode = "approval-required";
        let workspaceRoot = defaultCwd;
        if (Option.isSome(maybeProjection)) {
          const thread = yield* maybeProjection.value
            .getThread(scope.thread.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (thread !== null) {
            projectId = String(thread.projectId);
            runtimeMode = thread.runtimeMode;
            if (thread.worktreePath) {
              workspaceRoot = thread.worktreePath;
            } else if (Option.isSome(maybeProjectService)) {
              const proj = yield* maybeProjectService.value
                .getById(thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(proj)) {
                workspaceRoot = proj.value.workspaceRoot;
              }
            }
          }
        }
        return {
          principalId: `agent:${String(scope.thread.providerInstanceId)}`,
          missionId: String(scope.thread.threadId),
          projectId,
          workspaceRoot,
          runtimeMode,
          clientKind: "agent-thread",
          ...(scope.thread.coreGrantId !== undefined
            ? { coreGrantId: scope.thread.coreGrantId }
            : {}),
        };
      }

      if (scope.client !== undefined) {
        const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          principalId: `mcp-client:${scope.client.sessionId}`,
          missionId: `mcp-client:${scope.client.sessionId}`,
          projectId: String(scope.environmentId),
          workspaceRoot: defaultCwd,
          runtimeMode: ceiling.runtimeMode,
          clientKind: "outside-mcp",
          ...(scope.client.coreGrantId !== undefined
            ? { coreGrantId: scope.client.coreGrantId }
            : {}),
        };
      }

      return {
        principalId: scope.requestNamespace,
        missionId: scope.requestNamespace,
        projectId: String(scope.environmentId),
        workspaceRoot: defaultCwd,
        runtimeMode: "auto",
        clientKind: "user",
      };
    });
});

export const layer = McpToolAccess.toLayer(
  ServerDeskGateToolkit,
  Effect.gen(function* () {
    const resolveFor = yield* buildCallerResolver;
    const resolveWith = Effect.fn("DeskGateHandlers.resolveWith")(function* (toolName: string) {
      return yield* resolveFor(toolName);
    });
    // `McpToolAccess.reads` avoids double-mediating coarse `mcp.tool.*` classes;
    // DeskGateHostLive mediates every underlying fs/process effect per R18.
    const raw = {
      read_file: makeDeskGateHandlers(resolveWith("read_file")).read_file,
      read_multiple_files: makeDeskGateHandlers(resolveWith("read_multiple_files"))
        .read_multiple_files,
      write_file: makeDeskGateHandlers(resolveWith("write_file")).write_file,
      edit_block: makeDeskGateHandlers(resolveWith("edit_block")).edit_block,
      create_directory: makeDeskGateHandlers(resolveWith("create_directory")).create_directory,
      list_directory: makeDeskGateHandlers(resolveWith("list_directory")).list_directory,
      move_file: makeDeskGateHandlers(resolveWith("move_file")).move_file,
      get_file_info: makeDeskGateHandlers(resolveWith("get_file_info")).get_file_info,
      start_process: makeDeskGateHandlers(resolveWith("start_process")).start_process,
      interact_with_process: makeDeskGateHandlers(resolveWith("interact_with_process"))
        .interact_with_process,
      read_process_output: makeDeskGateHandlers(resolveWith("read_process_output"))
        .read_process_output,
      force_terminate: makeDeskGateHandlers(resolveWith("force_terminate")).force_terminate,
      list_sessions: makeDeskGateHandlers(resolveWith("list_sessions")).list_sessions,
      list_processes: makeDeskGateHandlers(resolveWith("list_processes")).list_processes,
      kill_process: makeDeskGateHandlers(resolveWith("kill_process")).kill_process,
      get_config: makeDeskGateHandlers(resolveWith("get_config")).get_config,
      set_config_value: makeDeskGateHandlers(resolveWith("set_config_value")).set_config_value,
      start_search: makeDeskGateHandlers(resolveWith("start_search")).start_search,
      get_more_search_results: makeDeskGateHandlers(resolveWith("get_more_search_results"))
        .get_more_search_results,
      stop_search: makeDeskGateHandlers(resolveWith("stop_search")).stop_search,
      list_searches: makeDeskGateHandlers(resolveWith("list_searches")).list_searches,
    };

    return {
      read_file: McpToolAccess.reads(raw.read_file),
      read_multiple_files: McpToolAccess.reads(raw.read_multiple_files),
      write_file: McpToolAccess.reads(raw.write_file),
      edit_block: McpToolAccess.reads(raw.edit_block),
      create_directory: McpToolAccess.reads(raw.create_directory),
      list_directory: McpToolAccess.reads(raw.list_directory),
      move_file: McpToolAccess.reads(raw.move_file),
      get_file_info: McpToolAccess.reads(raw.get_file_info),
      start_process: McpToolAccess.reads(raw.start_process),
      interact_with_process: McpToolAccess.reads(raw.interact_with_process),
      read_process_output: McpToolAccess.reads(raw.read_process_output),
      force_terminate: McpToolAccess.reads(raw.force_terminate),
      list_sessions: McpToolAccess.reads(raw.list_sessions),
      list_processes: McpToolAccess.reads(raw.list_processes),
      kill_process: McpToolAccess.reads(raw.kill_process),
      get_config: McpToolAccess.reads(raw.get_config),
      set_config_value: McpToolAccess.reads(raw.set_config_value),
      start_search: McpToolAccess.reads(raw.start_search),
      get_more_search_results: McpToolAccess.reads(raw.get_more_search_results),
      stop_search: McpToolAccess.reads(raw.stop_search),
      list_searches: McpToolAccess.reads(raw.list_searches),
    } satisfies McpToolAccess.Handlers<typeof ServerDeskGateToolkit.tools>;
  }),
);
