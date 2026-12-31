import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as McpSchema from "effect/ai/McpSchema";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { assertBotPersonalOwnerAccess } from "./botOrchestrationAccess.ts";
import * as McpCallBudget from "./McpCallBudget.ts";
import * as ToolFailures from "./ToolFailures.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertBroadestAccess,
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
  audit?: Audit,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/** An audited tool logs every call, keeps to its caller's call budget and gives up at `timeout`. */
interface Audit {
  readonly timeout: Duration.Duration;
}
const AUDIT: Audit = { timeout: Duration.minutes(2) };

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** What a call answered in a linked environment does here before it returns. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  result: A,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;
let auditOf: <Handler>(declaration: Declaration<Handler>) => Audit | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  readonly #audit: Audit | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
    audit: Audit | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
    this.#audit = audit;
  }
  static {
    declare = (handle, remote, forwarded, audit) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
        audit,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
    auditOf = (declaration) => declaration.#audit;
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

/**
 * An agent can start a turn on its own and call a tool before the run that shows the turn is
 * active, so wait for that run. It needs the thread's lock to start: never wait under one.
 */
const liveCaller = Effect.fn("McpToolAccess.liveCaller")(function* <E, R>(
  load: Effect.Effect<Caller, E, R>,
) {
  const wakes = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const loadActive = Effect.gen(function* () {
    while (true) {
      // Taken before the read, so a run that starts during it is not missed.
      const nextRun = thread === undefined ? undefined : wakes.settled?.(thread.threadId);
      const current = yield* load;
      if (nextRun === undefined || current.caller?.activeRunId !== null) return current;
      yield* nextRun;
    }
  });
  const current = yield* loadActive.pipe(
    Effect.timeoutOption("60 seconds"),
    Effect.flatMap(Option.match({ onNone: () => load, onSome: Effect.succeed })),
  );
  yield* assertLiveCaller(current);
  return current;
});

const writingCaller = refuseReadOnlyClient.pipe(Effect.andThen(liveCaller(loadCaller())));

const orchestratingCaller = refuseReadOnlyClient.pipe(Effect.andThen(liveCaller(readCaller())));

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

// Each of these reads holds one of the server's four SQLite readers for seconds on a large
// database. A burst of agents reading history took every reader, and UI reads waited behind them.
const historyReads = Semaphore.makeUnsafe(2);

/** A read over many threads or a whole timeline. Only two run at once; the rest wait their turn. */
export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  reads((params: P) => historyReads.withPermits(1)(handle(params)));

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(
  handle: (params: P, activeRunId: RunId | null) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(({ caller }) => handle(params, caller?.activeRunId ?? null)),
      ),
    undefined,
  );

/** Acts as the calling thread in the name of this environment's owner, so linked work may not. */
export const actsAsOwner = <P, A, E, R>(
  what: string,
  handle: (params: P, activeRunId: RunId | null) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.tap((caller) => assertNotLinked(caller, what)),
        Effect.flatMap(({ caller }) => handle(params, caller?.activeRunId ?? null)),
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
    readonly linkedCallers?: "allowed" | { readonly refused: string };
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(
                caller,
                options?.linkedCallers?.refused ?? "change this environment's scheduled tasks",
              ),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/**
 * Drives work that runs for this environment's owner in modes its definition picks, such as a
 * workflow run. `what` names it in a refusal, after "can" or "cannot".
 */
export const writesOwnerWork = <P, A, E, R>(
  what: string,
  handle: (params: P) => Effect.Effect<A, E, R>,
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) => assertNotLinked(caller, what)),
    Effect.tap((caller) => assertBroadestAccess(caller, what)),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params))),
    () => check,
  );
};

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
            .pipe(Effect.mapError(() => ToolFailures.atStage(unavailable(), "target")));
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target, caller.scope.client);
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
    undefined,
    auditOf(first) ?? auditOf(second),
  );
};

/**
 * `declaration`, whose result from a linked environment then goes through
 * `forwarded` here, for what this environment records about the call.
 */
export const afterForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E2, R2>,
) =>
  declare(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
    auditOf(declaration),
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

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
  const allow = (caller: Caller) =>
    (options?.linkedCallers === "allowed"
      ? Effect.void
      : assertNotLinked(caller, changesEnvironment)
    ).pipe(
      Effect.andThen(assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment)),
    );
  // Handlers check again under a thread lock, where nothing may wait for a wake's run.
  const recheck = readCaller().pipe(Effect.tap(assertLiveCaller), Effect.tap(allow));
  return declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap(allow),
        Effect.flatMap(() => handle(params, recheck)),
      ),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
    undefined,
    AUDIT,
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

const THREAD_ONLY = new Set<unknown>([
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenWithoutBackgroundWait,
  McpInvocationContext.botThreadsOnly,
  McpInvocationContext.ownerThreadsOnly,
  McpInvocationContext.ownerThreadsWhilePingFilesOn,
  McpInvocationContext.ownerThreadsWhilePingAdminOn,
  McpInvocationContext.ownerThreadsWhilePingSearchOn,
  McpInvocationContext.ownerThreadsWhilePingInboxOn,
  McpInvocationContext.ownerThreadsWhilePingScheduleOn,
  McpInvocationContext.ownerThreadsWhileTandemMemoryOn,
  McpInvocationContext.ownerThreadsWhileTandemTaskLedgerOn,
  McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn,
  McpInvocationContext.ownerThreadsWhileTandemRoutinesOn,
  McpInvocationContext.ownerThreadsWithTandemActor,
  McpInvocationContext.ownerThreadsWhileTandemLiveSessionOn,
  McpInvocationContext.ownerThreadsWhileProblemReportsOn,
  McpInvocationContext.threadsWhileStudioOn,
  McpInvocationContext.threadsWhileDesignCatalogOn,
]);

/**
 * Marks a declaration audited (house rules REVIEW-06, REVIEW-07): one log line per call, refused
 * calls included, a per-caller call budget, and a timeout. `writesEnvironment` is audited already.
 */
export const audited = <P, A, E, R>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  timeout: Duration.Duration = AUDIT.timeout,
) =>
  declare(
    checkedHandler(declaration),
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwardedOf(declaration) as Forwarded<P, A, E, R> | undefined,
    { timeout },
  );

const rateLimited = (retryAfterMs: number) =>
  new OrchestratorMcpFailure({
    code: "rate_limited",
    message: `Over ${McpCallBudget.CALLS_PER_MINUTE} calls a minute to T3 Code's configuration tools. Retry in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s.`,
  });

const timedOut = (tool: string) =>
  new OrchestratorMcpFailure({
    code: "timed_out",
    message: `${tool} did not finish in time and was stopped. Read the current state before you retry.`,
  });

/** Arguments stay out of the log line: they carry prompts, paths and secrets. */
const withAudit =
  <A, E, R>(tool: string, audit: Audit, handle: (params: unknown) => Effect.Effect<A, E, R>) =>
  (params: unknown) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const budget = yield* McpCallBudget.McpCallBudget;
      const span = yield* Effect.currentSpan.pipe(Effect.option);
      const environmentId =
        Predicate.hasProperty(params, "environmentId") && typeof params.environmentId === "string"
          ? params.environmentId
          : undefined;
      const retryAfterMs = budget.take(McpInvocationContext.pendingUploadOwner(scope), startedAt);
      const call: Effect.Effect<A, E | OrchestratorMcpFailure, R> =
        retryAfterMs === 0
          ? handle(params).pipe(
              Effect.timeoutOrElse({
                duration: audit.timeout,
                orElse: () => Effect.fail(timedOut(tool)),
              }),
            )
          : Effect.fail(rateLimited(retryAfterMs));
      return yield* call.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
            const failed = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);
            const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
            const errorCode = Option.isSome(error)
              ? ToolFailures.declaredFailureCode(error.value)
              : undefined;
            yield* Effect.logInfo("MCP audited call").pipe(
              Effect.annotateLogs({
                "mcp.tool": tool,
                "mcp.caller": scope.thread !== undefined ? "thread" : "client",
                "mcp.environmentId": scope.environmentId,
                ...(scope.thread === undefined ? {} : { "mcp.threadId": scope.thread.threadId }),
                ...(scope.client === undefined ? {} : { "mcp.client": scope.client.label }),
                ...(environmentId === undefined
                  ? {}
                  : { "mcp.targetEnvironmentId": environmentId }),
                ...(Option.isSome(span) ? { "mcp.traceId": span.value.traceId } : {}),
                "mcp.outcome": Exit.isSuccess(exit) ? "ok" : failed ? "error" : "cancelled",
                ...(errorCode === undefined ? {} : { "mcp.errorCode": errorCode }),
                "mcp.durationMs": durationMs,
              }),
            );
          }),
        ),
      );
    });

/** Schema failures occur before the toolkit handler can spend its budget or log the call. */
export const auditedInvalidArguments = Effect.fn("McpToolAccess.auditedInvalidArguments")(
  function* (name: string, fields: string[]) {
    const failure = new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Invalid arguments for " +
        name +
        (fields.length
          ? " in " + fields.join(", ")
          : " (unknown field or invalid argument shape)") +
        ". Check the advertised parameter names, types and limits, then retry.",
    });
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scope)) return failure;
    return yield* withAudit(name, AUDIT, () => Effect.fail(failure))({}).pipe(
      Effect.flip,
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope.value),
    );
  },
);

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
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      !THREAD_ONLY.has(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen))
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    if (!takesLinkedEnvironment(tool)) continue;
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        if (target === undefined) return yield* here(params);
        const failure = yield* ToolFailures.ToolCallFailure;
        if (failure !== undefined) failure.linked = true;
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* assertBotPersonalOwnerAccess(
          scope,
          name === "t3_thread_launch" || name === "t3_thread_send"
            ? { requireDirectOwnerTurn: true }
            : undefined,
        );
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const result = yield* forwarding.value.call(scope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? result : yield* forwarded(params, target, result);
      });
  }
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const audit = auditOf(declaration);
    if (audit === undefined || handlers[name] === undefined) continue;
    handlers[name] = withAudit(
      name,
      audit,
      handlers[name] as (params: unknown) => Effect.Effect<unknown, unknown>,
    );
  }
  // The MCP result of a declared failure is its message, so its code is noted here for analytics.
  for (const [name, handle] of Object.entries(handlers)) {
    const run = handle as (
      params: unknown,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = (params: unknown) =>
      Effect.flatMap(ToolFailures.ToolCallFailure, (call) => {
        if (call !== undefined) call.started = true;
        return run(params);
      }).pipe(
        Effect.tapError(
          Effect.fnUntraced(function* (error) {
            const failure = yield* ToolFailures.ToolCallFailure;
            const code = ToolFailures.declaredFailureCode(error);
            if (failure === undefined || code === undefined) return;
            failure.code = code;
            if (
              code === "orchestration_error" &&
              (name === "t3_thread_read" || name === "t3_thread_send" || name === "html_preview")
            ) {
              failure.stage = ToolFailures.orchestrationStage(error);
            }
          }),
        ),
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
