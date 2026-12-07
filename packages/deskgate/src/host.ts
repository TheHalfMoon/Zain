import type { RuntimeMode } from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { DeskGateError, DeskGateReceipt, DeskGateWebAuthnAssertion } from "./schemas.ts";
import type { ProcessPromptState } from "./process/processState.ts";
import type { DeskGateSearchResultEntry, DeskGateSearchType } from "./search/searchState.ts";

export interface DeskGateCaller {
  readonly principalId: string;
  readonly missionId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly runtimeMode: RuntimeMode;
  readonly clientKind: "agent-thread" | "outside-mcp" | "user" | "zain-system";
  readonly coreGrantId?: string | undefined;
}

/** Test-only mutation flags for DG-N01..DG-N16 controls; zero production callers. */
export interface DeskGateBypassFlags {
  readonly skipAdapterPepCall?: boolean | undefined;
  readonly usePathResolveInsteadOfRealpath?: boolean | undefined;
  readonly bypassCoreHealth?: boolean | undefined;
  readonly allowConfigMutation?: boolean | undefined;
  readonly injectCommandBlocklistAsSoleGate?: boolean | undefined;
  readonly skipKillOwnershipCheck?: boolean | undefined;
  readonly skipSessionScopeCheck?: boolean | undefined;
  readonly acceptSessionScopeAsAssertionAuthority?: boolean | undefined;
  readonly skipOperationInputConflictCheck?: boolean | undefined;
  readonly deriveOperationIdFromAttempt?: boolean | undefined;
  readonly forceAutoMarkCompletedOnCrash?: boolean | undefined;
  readonly simulateCrashMidWrite?: boolean | undefined;
  readonly skipSearchResultRealpathFilter?: boolean | undefined;
  readonly simulateOutgoingNetworkCall?: ((host: string, port: number) => void) | undefined;
}

export class DeskGateBypassService extends Context.Service<
  DeskGateBypassService,
  DeskGateBypassFlags
>()("@thehalfmoon/deskgate/host/DeskGateBypassService") {}

export interface DeskGateEffectAuth {
  readonly operationKey?: string | undefined;
  readonly approvalGrantId?: string | undefined;
  readonly webAuthnAssertion?: DeskGateWebAuthnAssertion | undefined;
}

export interface DeskGateFsMetadata {
  readonly exists: boolean;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly sizeBytes: number;
  readonly modifiedAtMs: number | null;
}

export interface DeskGateDirEntryInfo {
  readonly name: string;
  readonly kind: "file" | "directory" | "reparse";
  readonly sizeBytes: number;
}

export interface DeskGateHostShape {
  readonly readFileBytes: (
    caller: DeskGateCaller,
    input: { readonly path: string; readonly isUrl?: boolean | undefined } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly resolvedPath: string;
      readonly bytes: Uint8Array;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly readMultipleFilesBytes: (
    caller: DeskGateCaller,
    input: { readonly paths: ReadonlyArray<string> } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly items: ReadonlyArray<
        | { readonly path: string; readonly ok: true; readonly bytes: Uint8Array }
        | { readonly path: string; readonly ok: false; readonly error: string }
      >;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly readForEdit: (
    caller: DeskGateCaller,
    path: string,
  ) => Effect.Effect<
    {
      readonly resolvedPath: string;
      readonly content: string;
      readonly preimageObjectId: {
        readonly volumeSerial: string;
        readonly fileId: string;
        readonly linkCount: number;
      } | null;
      readonly preimageSha256: string;
    },
    DeskGateError
  >;

  readonly writeFileText: (
    caller: DeskGateCaller,
    input: {
      readonly path: string;
      readonly content: string;
      readonly mode: "rewrite" | "append";
      readonly effectClass?: "fs.write" | "fs.edit" | undefined;
      readonly preimageObjectId?:
        | {
            readonly volumeSerial: string;
            readonly fileId: string;
            readonly linkCount: number;
          }
        | null
        | undefined;
      readonly preimageSha256?: string | undefined;
    } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly resolvedPath: string;
      readonly bytesWritten: number;
      readonly lineCount: number;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly createDirectory: (
    caller: DeskGateCaller,
    input: { readonly path: string } & DeskGateEffectAuth,
  ) => Effect.Effect<
    { readonly resolvedPath: string; readonly created: boolean; readonly receipt: DeskGateReceipt },
    DeskGateError
  >;

  readonly listDirectory: (
    caller: DeskGateCaller,
    input: { readonly path: string; readonly depth?: number | undefined } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly resolvedPath: string;
      readonly entries: ReadonlyArray<DeskGateDirEntryInfo>;
      readonly truncated: boolean;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly moveFile: (
    caller: DeskGateCaller,
    input: { readonly source: string; readonly destination: string } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly source: string;
      readonly destination: string;
      readonly moved: boolean;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly getFileInfo: (
    caller: DeskGateCaller,
    input: { readonly path: string } & DeskGateEffectAuth,
  ) => Effect.Effect<
    DeskGateFsMetadata & { readonly resolvedPath: string; readonly receipt: DeskGateReceipt },
    DeskGateError
  >;

  readonly startProcess: (
    caller: DeskGateCaller,
    input: {
      readonly command: string;
      readonly timeoutMs: number;
      readonly shell?: string | undefined;
      readonly cwd?: string | undefined;
    } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly sessionId: string;
      readonly pid: number;
      readonly shell: string;
      readonly state: ProcessPromptState;
      readonly output: string;
      readonly exitCode: number | null;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly interactWithProcess: (
    caller: DeskGateCaller,
    input: {
      readonly sessionId: string;
      readonly input: string;
      readonly redactedPreview: string;
      readonly timeoutMs: number;
      readonly waitForPrompt?: boolean | undefined;
    } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly sessionId: string;
      readonly state: ProcessPromptState;
      readonly output: string;
      readonly exitCode: number | null;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly readProcessOutput: (
    caller: DeskGateCaller,
    input: {
      readonly sessionId: string;
      readonly timeoutMs?: number | undefined;
      readonly offset?: number | undefined;
      readonly length?: number | undefined;
    },
  ) => Effect.Effect<
    {
      readonly sessionId: string;
      readonly state: ProcessPromptState;
      readonly output: string;
      readonly totalLines: number;
      readonly hasMore: boolean;
      readonly evictedLines: number;
      readonly exitCode: number | null;
    },
    DeskGateError
  >;

  readonly forceTerminate: (
    caller: DeskGateCaller,
    input: { readonly sessionId: string } & DeskGateEffectAuth,
  ) => Effect.Effect<
    { readonly sessionId: string; readonly terminated: boolean; readonly receipt: DeskGateReceipt },
    DeskGateError
  >;

  readonly listSessions: (caller: DeskGateCaller) => Effect.Effect<
    ReadonlyArray<{
      readonly sessionId: string;
      readonly pid: number;
      readonly command: string;
      readonly cwd: string;
      readonly state: ProcessPromptState;
      readonly exitCode: number | null;
    }>,
    DeskGateError
  >;

  readonly listProcesses: (
    caller: DeskGateCaller,
    input: { readonly includeSystem?: boolean | undefined } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly processes: ReadonlyArray<{
        readonly pid: number;
        readonly sessionId?: string | undefined;
        readonly command: string;
        readonly ownedByZain: boolean;
      }>;
      readonly receipt?: DeskGateReceipt | undefined;
    },
    DeskGateError
  >;

  readonly killProcess: (
    caller: DeskGateCaller,
    input: { readonly pid: number } & DeskGateEffectAuth,
  ) => Effect.Effect<
    { readonly pid: number; readonly terminated: boolean; readonly receipt: DeskGateReceipt },
    DeskGateError
  >;

  readonly getConfig: (caller: DeskGateCaller) => Effect.Effect<{
    readonly policyMode: string;
    readonly criticalScopes: ReadonlyArray<string>;
    readonly mediationEnforced: boolean;
  }>;

  readonly startSearch: (
    caller: DeskGateCaller,
    input: {
      readonly path: string;
      readonly pattern: string;
      readonly searchType: DeskGateSearchType;
      readonly filePattern?: string | undefined;
      readonly ignoreCase?: boolean | undefined;
      readonly maxResults?: number | undefined;
      readonly includeHidden?: boolean | undefined;
      readonly contextLines?: number | undefined;
      readonly literalSearch?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
    } & DeskGateEffectAuth,
  ) => Effect.Effect<
    {
      readonly sessionId: string;
      readonly isComplete: boolean;
      readonly results: ReadonlyArray<DeskGateSearchResultEntry>;
      readonly totalResults: number;
      readonly hasMore: boolean;
      readonly runtimeMs: number;
      readonly truncated: boolean;
      readonly fsReadReceipt: DeskGateReceipt;
      readonly receipt: DeskGateReceipt;
    },
    DeskGateError
  >;

  readonly getMoreSearchResults: (
    caller: DeskGateCaller,
    input: {
      readonly sessionId: string;
      readonly offset?: number | undefined;
      readonly length?: number | undefined;
    },
  ) => Effect.Effect<
    {
      readonly sessionId: string;
      readonly results: ReadonlyArray<DeskGateSearchResultEntry>;
      readonly totalResults: number;
      readonly hasMore: boolean;
      readonly isComplete: boolean;
      readonly runtimeMs: number;
      readonly truncated: boolean;
    },
    DeskGateError
  >;

  readonly stopSearch: (
    caller: DeskGateCaller,
    input: { readonly sessionId: string },
  ) => Effect.Effect<
    { readonly sessionId: string; readonly stopped: boolean; readonly totalResults: number },
    DeskGateError
  >;

  readonly listSearches: (caller: DeskGateCaller) => Effect.Effect<
    ReadonlyArray<{
      readonly sessionId: string;
      readonly path: string;
      readonly pattern: string;
      readonly searchType: DeskGateSearchType;
      readonly isComplete: boolean;
      readonly totalResults: number;
      readonly runtimeMs: number;
    }>,
    DeskGateError
  >;

  readonly mutatePolicyForMutationTest?: (
    caller: DeskGateCaller,
    key: string,
    value: unknown,
  ) => Effect.Effect<void, DeskGateError>;
}

export class DeskGateHost extends Context.Service<DeskGateHost, DeskGateHostShape>()(
  "@thehalfmoon/deskgate/host/DeskGateHost",
) {}
