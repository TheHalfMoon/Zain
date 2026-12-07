import type { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { applyEditBlock } from "./edit/editBlock.ts";
import { decodeReadBytes, DEFAULT_READ_LINE_LIMIT } from "./fs/readers.ts";
import {
  DeskGateBypassService,
  type DeskGateCaller,
  DeskGateHost,
  type DeskGateHostShape,
} from "./host.ts";
import {
  MAX_PROCESS_WAIT_MS,
  MAX_SESSION_BUFFER_BYTES,
  MAX_TOTAL_BUFFER_BYTES,
} from "./process/outputPaging.ts";
import { redactTerminalInputForProposal } from "./process/processState.ts";
import { DeskGateError } from "./schemas.ts";
import { validateSearchFilePattern } from "./search/searchState.ts";
import type { DeskGateToolkit } from "./tools.ts";

type DeskGateBaseHandlers = Toolkit.HandlersFrom<typeof DeskGateToolkit.tools>;
type DeskGateToolsMap = typeof DeskGateToolkit.tools;

export type DeskGateHandlers<R = never> = {
  readonly [K in keyof DeskGateBaseHandlers]: (
    params: Parameters<DeskGateBaseHandlers[K]>[0],
  ) => Effect.Effect<Tool.Success<DeskGateToolsMap[K]>, DeskGateError, DeskGateHost | R>;
};

const clampProcessWaitMs = (requested?: number | undefined): number => {
  if (requested === undefined || !Number.isFinite(requested)) return 1_000;
  return Math.max(0, Math.min(MAX_PROCESS_WAIT_MS, Math.floor(requested)));
};

const optionalAuth = (input: {
  readonly operationKey?: string | undefined;
  readonly approvalGrantId?: string | undefined;
  readonly webAuthnAssertion?:
    | {
        readonly proposalId: string;
        readonly challengeId?: string | undefined;
        readonly credentialId: string;
        readonly authenticatorData: string;
        readonly clientDataJSON: string;
        readonly signature: string;
      }
    | undefined;
}) => ({
  ...(input.operationKey !== undefined ? { operationKey: input.operationKey } : {}),
  ...(input.approvalGrantId !== undefined ? { approvalGrantId: input.approvalGrantId } : {}),
  ...(input.webAuthnAssertion !== undefined ? { webAuthnAssertion: input.webAuthnAssertion } : {}),
});

/** Pure DeskGate tool handlers bound to `DeskGateHost` with zero direct spawn/fs/net imports. */
export function makeDeskGateHandlers<R = never>(
  resolveCaller: Effect.Effect<DeskGateCaller, DeskGateError, R>,
) {
  const withHost = Effect.fn("deskgate.withHost")(function* <A>(
    fn: (host: DeskGateHostShape, caller: DeskGateCaller) => Effect.Effect<A, DeskGateError>,
  ): Effect.fn.Return<A, DeskGateError, DeskGateHost | R> {
    const host = yield* DeskGateHost;
    const caller = yield* resolveCaller;
    return yield* fn(host, caller);
  });

  return {
    read_file: (input) =>
      withHost(
        Effect.fn("deskgate.read_file")(function* (host, caller) {
          if (input.is_url === true) {
            return yield* new DeskGateError({
              code: "outside_workspace",
              message: "Remote URL reads are refused by local DeskGate; use Browser lane.",
            });
          }
          const res = yield* host.readFileBytes(caller, {
            path: input.path,
            isUrl: input.is_url,
            ...optionalAuth(input),
          });
          const decoded = decodeReadBytes(
            res.bytes,
            res.resolvedPath,
            input.offset ?? 0,
            input.length ?? DEFAULT_READ_LINE_LIMIT,
          );
          return {
            path: res.resolvedPath,
            kind: decoded.kind,
            content: decoded.content,
            ...(decoded.mimeType !== undefined ? { mimeType: decoded.mimeType } : {}),
            ...(decoded.totalLines !== undefined ? { totalLines: decoded.totalLines } : {}),
            ...(decoded.linesReturned !== undefined
              ? { linesReturned: decoded.linesReturned }
              : {}),
            ...(decoded.hasMore !== undefined ? { hasMore: decoded.hasMore } : {}),
            ...(decoded.lineEnding !== undefined ? { lineEnding: decoded.lineEnding } : {}),
            receipt: res.receipt,
          };
        }),
      ),

    read_multiple_files: (input) =>
      withHost(
        Effect.fn("deskgate.read_multiple_files")(function* (host, caller) {
          const res = yield* host.readMultipleFilesBytes(caller, {
            paths: input.paths,
            ...optionalAuth(input),
          });
          return {
            results: res.items.map((item) => {
              if (!item.ok) {
                return { path: item.path, ok: false, error: item.error };
              }
              const decoded = decodeReadBytes(item.bytes, item.path);
              return {
                path: item.path,
                ok: true,
                kind: decoded.kind,
                content: decoded.content,
                ...(decoded.mimeType !== undefined ? { mimeType: decoded.mimeType } : {}),
              };
            }),
            receipt: res.receipt,
          };
        }),
      ),

    write_file: (input) =>
      withHost(
        Effect.fn("deskgate.write_file")(function* (host, caller) {
          const res = yield* host.writeFileText(caller, {
            path: input.path,
            content: input.content,
            mode: input.mode ?? "rewrite",
            effectClass: "fs.write",
            ...optionalAuth(input),
          });
          return {
            path: res.resolvedPath,
            bytesWritten: res.bytesWritten,
            lineCount: res.lineCount,
            receipt: res.receipt,
          };
        }),
      ),

    edit_block: (input) =>
      withHost(
        Effect.fn("deskgate.edit_block")(function* (host, caller) {
          const existing = yield* host.readForEdit(caller, input.file_path);
          const edit = applyEditBlock({
            originalContent: existing.content,
            oldString: input.old_string,
            newString: input.new_string,
            expectedReplacements: input.expected_replacements,
          });
          if (!edit.applied || edit.nextContent === undefined) {
            return {
              path: existing.resolvedPath,
              applied: false,
              replacements: edit.replacements,
              lineEnding: edit.lineEnding,
              ...(edit.fuzzyDiff !== undefined ? { fuzzyDiff: edit.fuzzyDiff } : {}),
              ...(edit.similarity !== undefined ? { similarity: edit.similarity } : {}),
              message: edit.message,
            };
          }
          const writeRes = yield* host.writeFileText(caller, {
            path: existing.resolvedPath,
            content: edit.nextContent,
            mode: "rewrite",
            effectClass: "fs.edit",
            preimageObjectId: existing.preimageObjectId,
            preimageSha256: existing.preimageSha256,
            ...optionalAuth(input),
          });
          return {
            path: writeRes.resolvedPath,
            applied: true,
            replacements: edit.replacements,
            lineEnding: edit.lineEnding,
            message: edit.message,
            receipt: writeRes.receipt,
          };
        }),
      ),

    create_directory: (input) =>
      withHost(
        Effect.fn("deskgate.create_directory")(function* (host, caller) {
          const res = yield* host.createDirectory(caller, {
            path: input.path,
            ...optionalAuth(input),
          });
          return {
            path: res.resolvedPath,
            created: res.created,
            receipt: res.receipt,
          };
        }),
      ),

    list_directory: (input) =>
      withHost(
        Effect.fn("deskgate.list_directory")(function* (host, caller) {
          const res = yield* host.listDirectory(caller, {
            path: input.path,
            depth: input.depth,
            ...optionalAuth(input),
          });
          return {
            path: res.resolvedPath,
            entries: res.entries,
            truncated: res.truncated,
            receipt: res.receipt,
          };
        }),
      ),

    move_file: (input) =>
      withHost(
        Effect.fn("deskgate.move_file")(function* (host, caller) {
          return yield* host.moveFile(caller, {
            source: input.source,
            destination: input.destination,
            ...optionalAuth(input),
          });
        }),
      ),

    get_file_info: (input) =>
      withHost(
        Effect.fn("deskgate.get_file_info")(function* (host, caller) {
          const info = yield* host.getFileInfo(caller, {
            path: input.path,
            ...optionalAuth(input),
          });
          return {
            path: info.resolvedPath,
            exists: info.exists,
            isFile: info.isFile,
            isDirectory: info.isDirectory,
            sizeBytes: info.sizeBytes,
            modifiedAtMs: info.modifiedAtMs,
            receipt: info.receipt,
          };
        }),
      ),

    start_process: (input) =>
      withHost(
        Effect.fn("deskgate.start_process")(function* (host, caller) {
          const res = yield* host.startProcess(caller, {
            command: input.command,
            timeoutMs: clampProcessWaitMs(input.timeout_ms),
            shell: input.shell,
            cwd: input.cwd,
            ...optionalAuth(input),
          });
          return {
            ...res,
            executionContextCoverage: "UNKNOWN" as const,
          };
        }),
      ),

    interact_with_process: (input) =>
      withHost(
        Effect.fn("deskgate.interact_with_process")(function* (host, caller) {
          const redactedPreview = redactTerminalInputForProposal(input.input);
          const res = yield* host.interactWithProcess(caller, {
            sessionId: input.sessionId,
            input: input.input,
            redactedPreview,
            timeoutMs: clampProcessWaitMs(input.timeout_ms),
            waitForPrompt: input.wait_for_prompt,
            ...optionalAuth(input),
          });
          return {
            ...res,
            redactedPreview,
          };
        }),
      ),

    read_process_output: (input) =>
      withHost(
        Effect.fn("deskgate.read_process_output")(function* (host, caller) {
          return yield* host.readProcessOutput(caller, {
            sessionId: input.sessionId,
            timeoutMs:
              input.timeout_ms !== undefined ? clampProcessWaitMs(input.timeout_ms) : undefined,
            offset: input.offset,
            length: input.length,
          });
        }),
      ),

    force_terminate: (input) =>
      withHost(
        Effect.fn("deskgate.force_terminate")(function* (host, caller) {
          return yield* host.forceTerminate(caller, {
            sessionId: input.sessionId,
            ...optionalAuth(input),
          });
        }),
      ),

    list_sessions: (input) =>
      withHost(
        Effect.fn("deskgate.list_sessions")(function* (host, caller) {
          const sessions = yield* host.listSessions(caller);
          const filtered =
            input.sessionId !== undefined
              ? sessions.filter((s) => s.sessionId === input.sessionId)
              : sessions;
          return { sessions: filtered };
        }),
      ),

    list_processes: (input) =>
      withHost(
        Effect.fn("deskgate.list_processes")(function* (host, caller) {
          return yield* host.listProcesses(caller, {
            includeSystem: input.includeSystem,
            ...optionalAuth(input),
          });
        }),
      ),

    kill_process: (input) =>
      withHost(
        Effect.fn("deskgate.kill_process")(function* (host, caller) {
          return yield* host.killProcess(caller, {
            pid: input.pid,
            ...optionalAuth(input),
          });
        }),
      ),

    get_config: () =>
      withHost(
        Effect.fn("deskgate.get_config")(function* (host, caller) {
          const cfg = yield* host.getConfig(caller);
          return {
            readOnly: true,
            policyMode: cfg.policyMode,
            criticalScopes: [...cfg.criticalScopes],
            mediationEnforced: cfg.mediationEnforced,
            maxSessionBufferBytes: MAX_SESSION_BUFFER_BYTES,
            maxTotalBufferBytes: MAX_TOTAL_BUFFER_BYTES,
            maxProcessWaitMs: MAX_PROCESS_WAIT_MS,
          };
        }),
      ),

    set_config_value: Effect.fn("deskgate.set_config_value")(function* (input) {
      const bypass = Option.getOrUndefined(yield* Effect.serviceOption(DeskGateBypassService));
      if (bypass?.allowConfigMutation === true) {
        const host = yield* DeskGateHost;
        const caller = yield* resolveCaller;
        if (host.mutatePolicyForMutationTest) {
          yield* host.mutatePolicyForMutationTest(caller, input.key, input.value);
          return {
            refused: false,
            code: "mutation_control_config_mutated",
            message: `Mutation control mutated policy key ${input.key}.`,
          };
        }
      }
      return yield* new DeskGateError({
        code: "config_immutable",
        message: `set_config_value is refused in Zain: policy is controlled by Zain Core and WebAuthn approvals (key=${input.key}).`,
      });
    }),

    start_search: (input) =>
      withHost(
        Effect.fn("deskgate.start_search")(function* (host, caller) {
          const validatedFilePattern = yield* Effect.try({
            try: () => validateSearchFilePattern(input.filePattern),
            catch: (cause) =>
              new DeskGateError({
                code: "invalid_argument",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          });
          return yield* host.startSearch(caller, {
            path: input.path,
            pattern: input.pattern,
            searchType: input.searchType ?? "content",
            ...(validatedFilePattern !== null ? { filePattern: validatedFilePattern } : {}),
            ignoreCase: input.ignoreCase,
            maxResults: input.maxResults,
            includeHidden: input.includeHidden,
            contextLines: input.contextLines,
            literalSearch: input.literalSearch,
            timeoutMs:
              input.timeout_ms !== undefined ? clampProcessWaitMs(input.timeout_ms) : undefined,
            ...optionalAuth(input),
          });
        }),
      ),

    get_more_search_results: (input) =>
      withHost(
        Effect.fn("deskgate.get_more_search_results")(function* (host, caller) {
          return yield* host.getMoreSearchResults(caller, {
            sessionId: input.sessionId,
            offset: input.offset,
            length: input.length,
          });
        }),
      ),

    stop_search: (input) =>
      withHost(
        Effect.fn("deskgate.stop_search")(function* (host, caller) {
          return yield* host.stopSearch(caller, { sessionId: input.sessionId });
        }),
      ),

    list_searches: (input) =>
      withHost(
        Effect.fn("deskgate.list_searches")(function* (host, caller) {
          const searches = yield* host.listSearches(caller);
          const filtered =
            input.sessionId !== undefined
              ? searches.filter((s) => s.sessionId === input.sessionId)
              : searches;
          return { searches: filtered };
        }),
      ),
  } satisfies DeskGateHandlers<R>;
}
