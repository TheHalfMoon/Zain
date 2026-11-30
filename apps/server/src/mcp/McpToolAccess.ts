import {
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  CoreCallerAuthority,
  type CoreCallerAuthorityShape,
  CoreSeamBypassService,
  mediateServerEffect,
} from "../coreBridge/CoreSeamMediation.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { assertNotLinked, assertSameLink, callerLinkOrigin } from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

const encodeUnknownJson = Schema.encodeExit(Schema.fromJsonString(Schema.Unknown));

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("zain/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  mutates?: MutatesCheck<P>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

type MutatesCheck<P> = boolean | ((params: P) => boolean);

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;
let mutatesCheckOf: <Handler>(declaration: Declaration<Handler>) => MutatesCheck<never>;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** zain/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #mutates: MutatesCheck<never>;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    mutates: MutatesCheck<never>,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#mutates = mutates;
  }
  static {
    declare = (handle, remote, mutates = true) =>
      new Declaration(builtHere, handle, remote, mutates as MutatesCheck<never>);
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    mutatesCheckOf = (declaration) => declaration.#mutates;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
    false,
  );

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))),
    undefined,
    false,
  );

export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(() => handle(params)),
      ),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => handle(params)),
      ),
    () => writingCaller,
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* handle(params).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    () => writingCaller,
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  const mutatesFlags = [mutatesCheckOf(first), mutatesCheckOf(second)] as ReadonlyArray<
    MutatesCheck<P>
  >;
  const checkBranchMutates = (branchIndex: 0 | 1, params: P): boolean => {
    const check = mutatesFlags[branchIndex];
    return typeof check === "function" ? check(params) : Boolean(check);
  };
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
    (params) => checkBranchMutates(useFirst(params) ? 0 : 1, params),
  );
};

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, "change projects or environment settings"),
    ),
    Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const capturedEventStore = yield* Effect.serviceOption(OrchestrationEventStore);
  const capturedProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const maybeProjection = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const handlers: Record<string, unknown> = { ...checked };

  const resolveCallerAuthority = Effect.fn("McpToolAccess.resolveCallerAuthority")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    params: object,
  ) {
    const runtimeProjection = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const effectiveProjection = Option.isSome(runtimeProjection)
      ? runtimeProjection
      : maybeProjection;
    if (scope.client !== undefined) {
      let projectId = String(scope.environmentId);
      const paramRecord = params as Record<string, unknown>;
      const rawParamProjectId = paramRecord["projectId"];
      const rawParamThreadId = paramRecord["threadId"];
      if (typeof rawParamProjectId === "string" && rawParamProjectId.trim().length > 0) {
        projectId = rawParamProjectId;
      } else if (
        typeof rawParamThreadId === "string" &&
        rawParamThreadId.trim().length > 0 &&
        Option.isSome(effectiveProjection)
      ) {
        const paramThread = yield* effectiveProjection.value
          .getThread(ThreadId.make(rawParamThreadId))
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          );
        if (paramThread !== null) {
          projectId = String(paramThread.projectId);
        }
      }
      const authority: CoreCallerAuthorityShape = {
        kind: "outside-mcp",
        sessionId: scope.client.sessionId,
        access: scope.client.access,
        ...(scope.client.coreGrantId === undefined
          ? {}
          : { coreGrantId: scope.client.coreGrantId }),
      };
      return { authority, projectId };
    }
    if (scope.thread !== undefined) {
      let runtimeMode: RuntimeMode = "approval-required";
      let projectId: string | undefined;
      if (Option.isSome(effectiveProjection)) {
        const threadRecord = yield* effectiveProjection.value
          .getThread(scope.thread.threadId)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
            ),
          );
        if (threadRecord !== null) {
          runtimeMode = threadRecord.runtimeMode;
          projectId = String(threadRecord.projectId);
        }
      }
      const authority: CoreCallerAuthorityShape = {
        kind: "agent-thread",
        threadId: String(scope.thread.threadId),
        providerInstanceId: String(scope.thread.providerInstanceId),
        runtimeMode,
        ...(projectId === undefined ? {} : { projectId }),
        ...(scope.thread.coreGrantId === undefined
          ? {}
          : { coreGrantId: scope.thread.coreGrantId }),
      };
      return { authority, projectId: projectId ?? String(scope.environmentId) };
    }
    const authority: CoreCallerAuthorityShape = {
      kind: "user",
      principalId: scope.requestNamespace,
      projectId: String(scope.environmentId),
    };
    return { authority, projectId: String(scope.environmentId) };
  });

  const withCoreMutationGate = Effect.fn("McpToolAccess.withCoreMutationGate")(function* <A, E, R>(
    name: string,
    declaration: Declaration<unknown>,
    params: object,
    run: () => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<
    A,
    E | OrchestratorMcpFailure,
    R | McpInvocationContext.McpInvocationContext
  > {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const mutatesCheck = mutatesCheckOf(declaration);
    const isMutating =
      typeof mutatesCheck === "function" ? mutatesCheck(params as never) : Boolean(mutatesCheck);
    const { authority, projectId } = yield* resolveCallerAuthority(scope, params);
    const bypass = Option.getOrUndefined(yield* Effect.serviceOption(CoreSeamBypassService));

    if (!isMutating || bypass?.skipMcpCoreGate === true) {
      return yield* run().pipe(Effect.provideService(CoreCallerAuthority, authority));
    }

    const effectClass = scope.client !== undefined ? `mcp.write.${name}` : `mcp.tool.${name}`;
    const streamId =
      scope.thread !== undefined
        ? String(scope.thread.threadId)
        : `mcp-client:${scope.client?.sessionId ?? "anon"}`;
    const encodedPayload = encodeUnknownJson({ tool: name, params });
    const inputPayload = Exit.isSuccess(encodedPayload) ? encodedPayload.value : name;

    return yield* mediateServerEffect({
      capturedCoreBridge,
      capturedEventStore,
      capturedProjectStore,
      capturedProjectionStore: maybeProjection,
      projectId,
      ...(scope.thread !== undefined ? { threadId: String(scope.thread.threadId) } : {}),
      streamId,
      operationPrefix: "s6-mcp",
      effectClass,
      exactTarget: name,
      inputPayload,
      mapMediationError: (reason) =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Trusted Core denied MCP tool '${name}': ${reason}`,
        }),
      run,
    }).pipe(Effect.provideService(CoreCallerAuthority, authority));
  });

  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    if (tool === undefined || !takesLinkedEnvironment(tool)) {
      handlers[name] = (params: object) =>
        withCoreMutationGate(name, declaration, params, () => here(params));
      continue;
    }
    const remote = remoteCheckOf(declaration);
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      withCoreMutationGate(name, declaration, { environmentId, ...params }, () =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const target = PeerForwarding.remoteTarget(scope, environmentId);
          if (target === undefined) return yield* here(params);
          if (scope.linkedEnvironments === false)
            return yield* PeerForwarding.linkedEnvironmentsOff;
          yield* (remote as RemoteCheck<typeof params>)(params);
          if (Option.isNone(forwarding)) return yield* linksUnavailable;
          return yield* forwarding.value.call(scope, tool, target, { ...params, environmentId });
        }),
      );
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
