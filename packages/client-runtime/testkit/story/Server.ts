import {
  AgentToolsList,
  HostResourcesSnapshot,
  McpGatewayServers,
  McpServerIcons,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderMcpSignInCompleteResult,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ServerLifecycleStreamEvent,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProviderUpdatedPayload,
  ServerSelfUpdateError,
  ServerSelfUpdateProgressEvent,
  ServerSettings,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
  WS_METHODS,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleStreamEvent as ServerLifecycleStreamEventType,
  type ServerLifecycleStreamReadyEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  type UsageSource,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { errorDisplayMessage, errorI18nMessage } from "../../src/errors/translatable.ts";
import { EnvironmentRpcSubscriptionObserver } from "../../src/rpc/client.ts";
import { bumpMcpGatewayRevision } from "../../src/state/mcpGatewayRevision.ts";
import { runAtomCommand } from "../../src/state/runtime.ts";
import {
  createServerEnvironmentAtoms,
  serverUpdateFailureText,
  serverUpdateStateAtom,
} from "../../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../../src/state/session.ts";
import {
  FakeWebSocket,
  makeDefaultServerConfig,
  type FakeHost,
  type FakeHostOptions,
} from "../FakeHost.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  ClientStoryStepError,
  atomRegistry,
  awaitAtom,
  awaitAtomSuccess,
  type ClientStoryState,
  type HostRef,
  type StoryStep,
} from "./Runner.ts";

const encodeLifecycleEvent = Schema.encodeSync(ServerLifecycleStreamEvent);
const encodeUpdateProgress = Schema.encodeSync(ServerSelfUpdateProgressEvent);
const encodeUpdateError = Schema.encodeSync(ServerSelfUpdateError);
const encodeProviderUpdated = Schema.encodeSync(ServerProviderUpdatedPayload);
const encodeHostResources = Schema.encodeSync(HostResourcesSnapshot);
const encodeMcpGatewayServers = Schema.encodeSync(McpGatewayServers);
const encodeMcpServerIcons = Schema.encodeSync(McpServerIcons);
const encodeMcpSignInComplete = Schema.encodeSync(ProviderMcpSignInCompleteResult);
const encodeToolsList = Schema.encodeSync(AgentToolsList);
const encodeTelemetryHistory = Schema.encodeSync(ResourceTelemetryHistory);
const encodeProcessHistory = Schema.encodeSync(ServerProcessResourceHistoryResult);
const encodeUsageSummary = Schema.encodeSync(UsageSummary);
const encodeUsagePricing = Schema.encodeSync(UsagePricing);
const encodeUsageReadError = Schema.encodeSync(UsageReadError);

const decodeTelemetryHistoryInput = Schema.decodeUnknownSync(ResourceTelemetryHistoryInput);
const decodeProcessHistoryInput = Schema.decodeUnknownSync(ServerProcessResourceHistoryInput);
const decodeUsageSummaryInput = Schema.decodeUnknownSync(UsageSummaryInput);
const decodeRefreshProvidersInput = Schema.decodeUnknownSync(
  Schema.Struct({
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(Schema.String),
  }),
);
const sameServerSettings = Schema.toEquivalence(ServerSettings);

const UNCOMMITTED_RESUME = {
  status: "failed",
  stage: "resuming",
  fromVersion: "0.0.30",
  targetVersion: "0.0.31",
  message: "The service launcher resumed without committing the requested server version.",
} as const;

const HEALTHY_TELEMETRY_SOURCE = {
  status: "healthy" as const,
  lastSampleAt: Option.none<DateTime.Utc>(),
  lastError: Option.none<string>(),
};

const TELEMETRY_HEALTH = {
  native: HEALTHY_TELEMETRY_SOURCE,
  desktop: HEALTHY_TELEMETRY_SOURCE,
  sidecarVersion: Option.none<string>(),
  sidecarPid: Option.none<number>(),
  restartCount: 0,
  collectionDurationMicros: 100,
  scannedProcessCount: 1,
  retainedProcessCount: 1,
  inaccessibleProcessCount: 0,
};

const TEST_PRICING: UsagePricing = {
  status: "unavailable",
  source: "test",
  fetchedAt: null,
  knownModels: 0,
};

type ServerAtoms = ReturnType<typeof createServerEnvironmentAtoms>;
type ServerAtomOptions = Omit<
  Parameters<typeof createServerEnvironmentAtoms>[1],
  "initialConfigValueAtom"
>;
type UpdateLossMode =
  | "cancel"
  | "no_progress"
  | "server_error"
  | "interrupt"
  | "socket"
  | "track_mismatch";
type HistoryAtomKind = "resourceTelemetryHistory" | "processResourceHistory";

interface ServerBootOptions {
  readonly atomOptions?: ServerAtomOptions;
  readonly interceptLifecycleClose?: boolean;
  readonly microtaskScheduler?: boolean;
}

interface RecordedLifecycleSub {
  readonly queue: Queue.Queue<ServerLifecycleStreamEventType>;
  readonly subscribed: Deferred.Deferred<void>;
}

interface HistoryRequestRecord {
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly sinceTimestamp?: number | undefined;
}

interface HistoryResponseSpec {
  readonly readAtOffsetMs: number;
  readonly retainedSampleCount: number;
  readonly buckets: ReadonlyArray<readonly [number, number, number]>;
  readonly incremental?: boolean;
}

type UsageHandlerMode =
  | {
      readonly kind: "scripted";
      readonly respond: (input: UsageSummaryInput, requestIndex: number) => UsageSummary;
    }
  | { readonly kind: "interruptFirst" }
  | { readonly kind: "failAwaitRefresh" }
  | { readonly kind: "staticPrice"; readonly price: number }
  | { readonly kind: "gatedFirst" };

interface ServerHostContext {
  updateFiber: Fiber.Fiber<AsyncResult.AsyncResult<unknown, unknown>> | undefined;
  updateBeforeGen: number;
  updateObserving: Deferred.Deferred<void> | undefined;
  updateOldReadyObserved: Deferred.Deferred<void> | undefined;
  updateReadyEvents: Queue.Queue<ServerLifecycleStreamReadyEvent> | undefined;
  updateProgressSent: Deferred.Deferred<void> | undefined;
  updateReleasePostProgress: Deferred.Deferred<void> | undefined;
  updateCancelObserved: Deferred.Deferred<void> | undefined;
  updateResumeSubscribed: Deferred.Deferred<void> | undefined;
  updateRequestSockets: Array<number>;
  updateRaceWinner: "settled" | "observing" | undefined;
  updateResult: AsyncResult.AsyncResult<unknown, unknown> | undefined;
  configGate: Deferred.Deferred<void> | undefined;
  nextRefreshProviders: ServerConfig["providers"];
  lifecycleSubscribeCalls: number;
  lifecycleSubs: Array<RecordedLifecycleSub>;
  welcomeNotifications: number;
  welcomeNotificationSnapshot: number;
  hostResourceReads: number;
  unmountHostResources: (() => void) | undefined;
  toolsCalls: number;
  gatewayCalls: number;
  iconCalls: number;
  unmountMcpGateway: (() => void) | undefined;
  historyRequests: Array<HistoryRequestRecord>;
  unmountHistory: (() => void) | undefined;
  usageRequests: Array<UsageSummaryInput>;
  usageStarted: Deferred.Deferred<void> | undefined;
  usageRelease: Deferred.Deferred<void> | undefined;
  usageInterruptedObserved: Deferred.Deferred<void> | undefined;
  usageIncludeRefreshingSource: boolean;
  usageQueryAtom: ReturnType<ServerAtoms["usageSummary"]> | undefined;
  unmountUsage: (() => void) | undefined;
  usageRequestCountSnapshot: number;
  queryCacheSizeSnapshot: number;
}

interface ServerStoryContext {
  registry: AtomRegistry.AtomRegistry | undefined;
  atoms: ServerAtoms | undefined;
  fakeTimersActive: boolean;
  interceptBaseline: boolean;
  baselineClosing: Deferred.Deferred<void> | undefined;
  reconnectedGate: Deferred.Deferred<void> | undefined;
  readonly hosts: Map<EnvironmentId, ServerHostContext>;
}

const storyServerContexts = new WeakMap<ClientStoryState, ServerStoryContext>();

const getStoryCtx = (state: ClientStoryState): ServerStoryContext => {
  let ctx = storyServerContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      registry: undefined,
      atoms: undefined,
      fakeTimersActive: false,
      interceptBaseline: false,
      baselineClosing: undefined,
      reconnectedGate: undefined,
      hosts: new Map(),
    };
    storyServerContexts.set(state, ctx);
  }
  return ctx;
};

const getHostCtx = (state: ClientStoryState, host: HostRef): ServerHostContext => {
  const story = getStoryCtx(state);
  let ctx = story.hosts.get(host.environmentId);
  if (ctx === undefined) {
    ctx = {
      updateFiber: undefined,
      updateBeforeGen: 0,
      updateObserving: undefined,
      updateOldReadyObserved: undefined,
      updateReadyEvents: undefined,
      updateProgressSent: undefined,
      updateReleasePostProgress: undefined,
      updateCancelObserved: undefined,
      updateResumeSubscribed: undefined,
      updateRequestSockets: [],
      updateRaceWinner: undefined,
      updateResult: undefined,
      configGate: undefined,
      nextRefreshProviders: [],
      lifecycleSubscribeCalls: 0,
      lifecycleSubs: [],
      welcomeNotifications: 0,
      welcomeNotificationSnapshot: 0,
      hostResourceReads: 0,
      unmountHostResources: undefined,
      toolsCalls: 0,
      gatewayCalls: 0,
      iconCalls: 0,
      unmountMcpGateway: undefined,
      historyRequests: [],
      unmountHistory: undefined,
      usageRequests: [],
      usageStarted: undefined,
      usageRelease: undefined,
      usageInterruptedObserved: undefined,
      usageIncludeRefreshingSource: false,
      usageQueryAtom: undefined,
      unmountUsage: undefined,
      usageRequestCountSnapshot: 0,
      queryCacheSizeSnapshot: 0,
    };
    story.hosts.set(host.environmentId, ctx);
  }
  return ctx;
};

const requireBooted = (
  state: ClientStoryState,
): { readonly atoms: ServerAtoms; readonly registry: AtomRegistry.AtomRegistry } => {
  const ctx = getStoryCtx(state);
  if (ctx.atoms === undefined || ctx.registry === undefined) {
    throw new Error(
      "Server atoms have not been booted in this story yet. Call Server.connect(...) or Server.bootAtoms(...) first.",
    );
  }
  return { atoms: ctx.atoms, registry: ctx.registry };
};

const makeReadyEvent = (
  descriptor: ExecutionEnvironmentDescriptor,
  serverVersion: string,
  at = "2026-09-01T00:00:00.000Z",
  updateOutcome?: ServerSelfUpdateOutcome,
): ServerLifecycleStreamReadyEvent => ({
  version: 1,
  sequence: 1,
  type: "ready",
  payload: {
    at,
    environment: { ...descriptor, serverVersion },
    ...(updateOutcome === undefined ? {} : { updateOutcome }),
  },
});

const safeDropSockets = Effect.fn("ServerStory.safeDropSockets")(function* (
  host: FakeHost,
  options?: { readonly code?: number; readonly reason?: string },
) {
  for (const socket of host.sockets) {
    while (socket.readyState === FakeWebSocket.CONNECTING) {
      yield* Effect.yieldNow;
    }
  }
  host.dropSockets(options);
});

const bootAtomsImpl = Effect.fn("ServerStory.bootAtoms")(function* (
  state: ClientStoryState,
  options?: ServerBootOptions,
) {
  const story = getStoryCtx(state);
  if (story.registry !== undefined) {
    story.registry.dispose();
    story.registry = undefined;
    story.atoms = undefined;
  }

  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;

  const observerLayer =
    options?.interceptLifecycleClose === true
      ? Layer.succeed(EnvironmentRpcSubscriptionObserver, {
          observe: Effect.fn("ServerStory.EnvironmentRpcSubscriptionObserver.observe")(
            (subscription) =>
              Effect.succeed(
                subscription.method === WS_METHODS.subscribeServerLifecycle &&
                  story.interceptBaseline
                  ? Effect.suspend(() => {
                      story.interceptBaseline = false;
                      const closing = story.baselineClosing;
                      const gate = story.reconnectedGate;
                      if (closing === undefined || gate === undefined) return Effect.void;
                      return Deferred.succeed(closing, undefined).pipe(
                        Effect.andThen(Deferred.await(gate)),
                      );
                    })
                  : Effect.void,
              ),
          ),
        })
      : undefined;

  const atomRuntime = Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
      ...(observerLayer === undefined ? [] : [observerLayer]),
    ),
  );
  const sessions = createEnvironmentSessionAtoms(atomRuntime);
  const atoms = createServerEnvironmentAtoms(atomRuntime, {
    ...options?.atomOptions,
    initialConfigValueAtom: sessions.initialConfigValueAtom,
  });

  const registry = yield* atomRegistry(
    options?.microtaskScheduler === true
      ? {
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        }
      : undefined,
  );

  story.atoms = atoms;
  story.registry = registry;
  return { atoms, registry };
});

const awaitLiveConfigImpl = Effect.fn("ServerStory.awaitLiveConfig")(function* (
  registry: AtomRegistry.AtomRegistry,
  atoms: ServerAtoms,
  environmentId: EnvironmentId,
) {
  yield* AtomRegistry.mount(registry, atoms.configProjection({ environmentId, input: {} }));
  yield* AtomRegistry.mount(registry, atoms.configValueAtom(environmentId));
  yield* awaitAtom(
    registry,
    atoms.configProjection({ environmentId, input: {} }),
    (result) => AsyncResult.isSuccess(result) && result.value.source === "live",
  );
  return yield* awaitAtom(
    registry,
    atoms.configValueAtom(environmentId),
    (config): config is ServerConfig => config !== null,
  );
});

const cursorSource = (refreshing: boolean): UsageSource => ({
  fingerprint: {
    hostId: "cursor.com",
    provider: "cursor",
    resolvedHomePath: "cursor-account:abc",
    volumeId: "abc",
  },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
  ...(refreshing ? { refreshing: true as const } : {}),
});

const makeUsageSummary = (
  input: UsageSummaryInput,
  price: number,
  overrides: Partial<UsageSummary> = {},
): UsageSummary => ({
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-04T12:00:00Z",
  ...input,
  buckets: [
    {
      day: input.sinceDay,
      provider: "codex",
      model: "custom-model",
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: price,
      cacheSavingsUsd: 0,
      costSource: price === 0 ? "unpriced" : "modelPriced",
      records: 1,
      unpricedRecords: price === 0 ? 1 : 0,
      sessions: 1,
    },
  ],
  sources: [],
  pricing: TEST_PRICING,
  scanDurationMs: 0,
  ...overrides,
});

const makeHistoryBucket = (
  baseMs: number,
  startOffsetMs: number,
  endOffsetMs: number,
  avgCpuPercent: number,
) => ({
  startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
  endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
  avgCpuPercent,
  maxCpuPercent: avgCpuPercent,
  maxRssBytes: 1_024,
  maxProcessCount: 1,
});

const flushMicrotasks = Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

const executeCommand = <Payload, A, E>(
  label: string,
  registry: AtomRegistry.AtomRegistry,
  command: Parameters<typeof runAtomCommand<Payload, A, E>>[1],
  payload: Payload,
): Effect.Effect<A, ClientStoryStepError> =>
  Effect.gen(function* () {
    const result = yield* Effect.promise((signal) =>
      runAtomCommand(registry, command, payload, {
        reportFailure: false,
        reportDefect: false,
        signal,
      }),
    );
    if (AsyncResult.isSuccess(result)) {
      return result.value;
    }
    const cause = Cause.squash(result.cause);
    return yield* new ClientStoryStepError({
      message: `${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    });
  });

export const Server = {
  UNCOMMITTED_RESUME,

  host(id: string, extra?: Partial<Omit<FakeHostOptions, "environmentId">>): HostRef {
    return Host.define(id, {
      label: id,
      httpBaseUrl: `https://${id}.example.test`,
      ...extra,
    });
  },

  updateHost(
    id: string,
    serverSelfUpdate: "boot-service" | "respawn" | "desktop-managed",
    serverSelfUpdateProgress = true,
  ): HostRef {
    return Host.define(id, {
      label: `Update Host (${id})`,
      httpBaseUrl: `https://${id}.example.test`,
      serverVersion: "0.0.30",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        serverSelfUpdate,
        serverSelfUpdateProgress,
      },
    });
  },

  provider(
    instanceId: string,
    driver: string,
    overrides: Partial<ServerConfig["providers"][number]> = {},
  ): ServerConfig["providers"][number] {
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [{ slug: "model-a", name: "Model A", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      ...overrides,
    };
  },

  usageInput(overrides: Partial<UsageSummaryInput> = {}): UsageSummaryInput {
    return {
      sinceDay: UsageDay.make("2026-09-01"),
      untilDay: UsageDay.make("2026-09-04"),
      timeZone: "UTC",
      ...overrides,
    };
  },

  cursorSource,

  usageSummary: makeUsageSummary,

  connect(
    hosts: HostRef | ReadonlyArray<HostRef>,
    options?: ServerBootOptions & { readonly mountLiveConfig?: boolean },
  ): StoryStep {
    const list = Array.isArray(hosts) ? hosts : [hosts];
    return doStep(
      `connect server atoms on ${list.map((h) => h.environmentId).join(", ")}`,
      (state) =>
        Effect.gen(function* () {
          for (const host of list) {
            yield* Client.registerBearer(host).run(state);
            yield* Client.awaitConnected(host, { minGeneration: 1 }).run(state);
          }
          const { atoms, registry } = yield* bootAtomsImpl(state, options);
          if (options?.mountLiveConfig !== false) {
            for (const host of list) {
              yield* awaitLiveConfigImpl(registry, atoms, host.environmentId);
            }
          }
        }),
    );
  },

  bootAtoms(options?: ServerBootOptions): StoryStep {
    return doStep("boot server environment atoms", (state) =>
      bootAtomsImpl(state, options).pipe(Effect.asVoid),
    );
  },

  restart(host: HostRef): StoryStep {
    return doStep(`restart client runtime and reconnect ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const story = getStoryCtx(state);
        if (story.registry !== undefined) {
          story.registry.dispose();
          story.registry = undefined;
          story.atoms = undefined;
        }
        yield* state.restart();
        yield* state.awaitState(
          host.environmentId,
          (s) => s.phase === "connected" && s.generation >= 1,
        );
      }),
    );
  },

  reconnect(
    host: HostRef,
    options?: { readonly code?: number; readonly awaitWelcomeReset?: boolean },
  ): StoryStep {
    return doStep(`reconnect ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const before = yield* state.currentState(host.environmentId);
        const nextGeneration = (before?.generation ?? 0) + 1;
        let welcomeClearedFiber: Fiber.Fiber<unknown> | undefined;
        if (options?.awaitWelcomeReset === true) {
          const { atoms, registry } = requireBooted(state);
          const welcomeAtom = atoms.welcome({ environmentId: host.environmentId, input: {} });
          welcomeClearedFiber = yield* awaitAtom(registry, welcomeAtom, AsyncResult.isInitial).pipe(
            Effect.forkChild,
          );
        }
        yield* safeDropSockets(state.host(host), { code: options?.code ?? 1012 });
        yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff");
        yield* TestClock.adjust("2 seconds");
        yield* state.awaitState(
          host.environmentId,
          (s) => s.phase === "connected" && s.generation >= nextGeneration,
        );
        if (welcomeClearedFiber !== undefined) {
          yield* Fiber.join(welcomeClearedFiber);
        }
      }),
    );
  },

  useFakePollingTimers(): StoryStep {
    return doStep("enable fake setTimeout polling timers", (state) =>
      Effect.gen(function* () {
        const story = getStoryCtx(state);
        if (story.fakeTimersActive) return;
        // `refreshEveryUntilFinal` in `src/state/runtime.ts` schedules polling with global `setTimeout`.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        story.fakeTimersActive = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (story.fakeTimersActive) {
              story.fakeTimersActive = false;
              vi.useRealTimers();
            }
          }),
        );
      }),
    );
  },

  advancePollingTimers(ms: number): StoryStep {
    return doStep(`advance polling timers by ${ms}ms`, () =>
      Effect.promise(() => vi.advanceTimersByTimeAsync(ms)),
    );
  },

  restorePollingTimers(): StoryStep {
    return doStep("restore real polling timers", (state) => {
      const story = getStoryCtx(state);
      if (story.fakeTimersActive) {
        story.fakeTimersActive = false;
        vi.useRealTimers();
      }
    });
  },

  configureUpdateLoss(
    host: HostRef,
    options: {
      readonly fromVersion?: string;
      readonly loss: UpdateLossMode;
      readonly trackMismatch?: ServerSelfUpdateError;
    },
  ): StoryStep {
    return doStep(`configure ${options.loss} update handler on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        const fromVersion = options.fromVersion ?? "0.0.30";
        const trackMismatch =
          options.trackMismatch ??
          new ServerSelfUpdateError({
            reason: "Track mismatch.",
            trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
          });

        const observing = yield* Deferred.make<void>();
        const oldReadyObserved = yield* Deferred.make<void>();
        const readyEvents = yield* Queue.unbounded<ServerLifecycleStreamReadyEvent>();
        const progressSent = yield* Deferred.make<void>();
        const releasePostProgress = yield* Deferred.make<void>();
        const cancelObserved = yield* Deferred.make<void>();
        let requested = false;

        ctx.updateObserving = observing;
        ctx.updateOldReadyObserved = oldReadyObserved;
        ctx.updateReadyEvents = readyEvents;
        ctx.updateProgressSent = progressSent;
        ctx.updateReleasePostProgress = releasePostProgress;
        ctx.updateCancelObserved = cancelObserved;
        ctx.updateRaceWinner = undefined;
        ctx.updateResult = undefined;

        h.setRpcHandler(WS_METHODS.subscribeServerLifecycle, ({ socket, request, interrupted }) =>
          Effect.gen(function* () {
            if (!requested) {
              socket.sendChunk(request.id, [
                encodeLifecycleEvent(makeReadyEvent(h.descriptor, fromVersion)),
              ]);
              yield* Deferred.await(interrupted);
              return;
            }
            yield* Deferred.succeed(observing, undefined);
            yield* Effect.raceFirst(
              Deferred.await(interrupted),
              Effect.forever(
                Queue.take(readyEvents).pipe(
                  Effect.tap((event) =>
                    Effect.gen(function* () {
                      socket.sendChunk(request.id, [encodeLifecycleEvent(event)]);
                      if (event.payload.environment.serverVersion === fromVersion) {
                        yield* Deferred.succeed(oldReadyObserved, undefined);
                      }
                    }),
                  ),
                ),
              ),
            );
          }),
        );

        h.setRpcHandler(WS_METHODS.serverUpdateServer, ({ socket, request }) =>
          Effect.sync(() => {
            requested = true;
            socket.sendExitFail(request.id, encodeUpdateError(trackMismatch));
          }),
        );

        h.setRpcHandler(
          WS_METHODS.serverUpdateServerWithProgress,
          ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              requested = true;
              if (options.loss === "no_progress") {
                socket.sendExitSuccess(request.id, null);
                return;
              }
              socket.sendChunk(request.id, [
                encodeUpdateProgress({ type: "progress", stage: "installing" }),
              ]);
              yield* Deferred.succeed(progressSent, undefined);
              if (options.loss === "cancel") {
                yield* Deferred.await(interrupted).pipe(
                  Effect.ensuring(Deferred.succeed(cancelObserved, undefined)),
                );
                return;
              }
              yield* Deferred.await(releasePostProgress);
              if (options.loss === "interrupt") {
                socket.sendExitInterrupt(request.id);
              } else if (options.loss === "server_error") {
                socket.sendExitFail(
                  request.id,
                  encodeUpdateError(
                    new ServerSelfUpdateError({ reason: "Archive verification failed." }),
                  ),
                );
              } else if (options.loss === "track_mismatch") {
                socket.sendExitFail(request.id, encodeUpdateError(trackMismatch));
              } else {
                yield* safeDropSockets(h, { code: 1006 });
              }
            }),
        );
      }),
    );
  },

  configureLauncherUpdate(
    host: HostRef,
    options: {
      readonly fromVersion?: string;
      readonly targetVersion?: string;
      readonly updateId?: string;
      readonly baselineAt?: string;
      readonly secondReadyAt: string;
      readonly finalReadyAt?: string;
      readonly finalOutcome?: ServerSelfUpdateOutcome;
      readonly interceptBaseline?: boolean;
    },
  ): StoryStep {
    return doStep(`configure launcher update handler on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const story = getStoryCtx(state);
        const ctx = getHostCtx(state, host);
        const fromVersion = options.fromVersion ?? "0.0.30";
        const targetVersion = options.targetVersion ?? "0.0.31";
        const updateId = options.updateId ?? "update-1";
        const baselineAt = options.baselineAt ?? "2026-08-01T00:00:00.000Z";
        const finalReadyAt = options.finalReadyAt ?? "2026-08-01T00:05:00.000Z";

        const resumeSubscribed = yield* Deferred.make<void>();
        ctx.updateResumeSubscribed = resumeSubscribed;
        ctx.updateRequestSockets = [];
        ctx.updateRaceWinner = undefined;
        ctx.updateResult = undefined;

        if (options.interceptBaseline === true) {
          story.baselineClosing = yield* Deferred.make<void>();
          story.reconnectedGate = yield* Deferred.make<void>();
          story.interceptBaseline = true;
        }

        let acknowledged = false;
        h.setRpcHandler(WS_METHODS.serverUpdateServerWithProgress, ({ socket, request }) =>
          Effect.sync(() => {
            acknowledged = true;
            ctx.updateRequestSockets.push(h.sockets.indexOf(socket));
            socket.sendChunk(request.id, [
              encodeUpdateProgress({
                type: "complete",
                result: { targetVersion, method: "boot-service", updateId },
              }),
            ]);
            socket.sendExitSuccess(request.id, null);
          }),
        );

        h.setRpcHandler(WS_METHODS.subscribeServerLifecycle, ({ socket, request, interrupted }) =>
          Effect.gen(function* () {
            if (!acknowledged) {
              socket.sendChunk(request.id, [
                encodeLifecycleEvent(makeReadyEvent(h.descriptor, fromVersion, baselineAt)),
              ]);
              yield* Deferred.await(interrupted);
              return;
            }
            yield* Deferred.succeed(resumeSubscribed, undefined);
            yield* Effect.raceFirst(
              Deferred.await(interrupted),
              Effect.gen(function* () {
                yield* Effect.sleep("1 second");
                socket.sendChunk(request.id, [
                  encodeLifecycleEvent(
                    makeReadyEvent(h.descriptor, fromVersion, options.secondReadyAt),
                  ),
                ]);
                yield* Effect.sleep("1 minute");
                socket.sendChunk(request.id, [
                  encodeLifecycleEvent(
                    makeReadyEvent(h.descriptor, targetVersion, finalReadyAt, options.finalOutcome),
                  ),
                ]);
                return yield* Effect.never;
              }),
            );
          }),
        );
      }),
    );
  },

  startUpdate(host: HostRef, targetVersion: string): StoryStep {
    return doStep(`start server update to ${targetVersion} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        ctx.updateBeforeGen = (yield* state.currentState(host.environmentId))?.generation ?? 0;
        ctx.updateRaceWinner = undefined;
        ctx.updateResult = undefined;
        ctx.updateFiber = yield* Effect.promise((signal) =>
          runAtomCommand(
            registry,
            atoms.updateServer,
            { environmentId: host.environmentId, input: { targetVersion } },
            { reportFailure: false, reportDefect: false, signal },
          ),
        ).pipe(Effect.forkChild);
      }),
    );
  },

  awaitUpdateInstalling(host: HostRef): StoryStep {
    return doStep(`await update installing on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        yield* Deferred.await(ctx.updateProgressSent!);
        yield* awaitAtom(
          registry,
          serverUpdateStateAtom(host.environmentId),
          (current) => current.status === "running" && current.stage === "installing",
        );
      }),
    );
  },

  cancelUpdate(host: HostRef): StoryStep {
    return expectStep(`cancel update on ${host.environmentId} and reset to idle`, (state) =>
      Effect.gen(function* () {
        const { registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const fiber = ctx.updateFiber!;
        yield* Fiber.interrupt(fiber);
        const cancelledExit = yield* Fiber.await(fiber);
        yield* Deferred.await(ctx.updateCancelObserved!);
        expect(Exit.isFailure(cancelledExit)).toBe(true);
        if (Exit.isFailure(cancelledExit)) {
          expect(Cause.hasInterruptsOnly(cancelledExit.cause)).toBe(true);
        }
        expect(registry.get(serverUpdateStateAtom(host.environmentId))).toEqual({ status: "idle" });
        expect(yield* Deferred.isDone(ctx.updateObserving!)).toBe(false);
      }),
    );
  },

  releaseUpdateLoss(
    host: HostRef,
    options: { readonly loss: UpdateLossMode; readonly reconnect?: boolean },
  ): StoryStep {
    return doStep(`trigger ${options.loss} during update on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        yield* Deferred.succeed(ctx.updateReleasePostProgress!, undefined);
        if (options.loss === "socket") {
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          if (options.reconnect === true) {
            yield* TestClock.adjust("2 seconds");
            yield* state.awaitState(
              host.environmentId,
              (s) => s.phase === "connected" && s.generation >= ctx.updateBeforeGen + 1,
            );
          }
        }
        const winner = yield* Effect.raceFirst(
          Fiber.join(ctx.updateFiber!).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                ctx.updateResult = result;
              }),
            ),
            Effect.as("settled" as const),
          ),
          Deferred.await(ctx.updateObserving!).pipe(Effect.as("observing" as const)),
        );
        ctx.updateRaceWinner = winner;
      }),
    );
  },

  pushUpdateReady(
    host: HostRef,
    version: string,
    options?: { readonly awaitOldObserved?: boolean },
  ): StoryStep {
    return doStep(`push ready (${version}) during resume on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        yield* Queue.offer(ctx.updateReadyEvents!, makeReadyEvent(h.descriptor, version));
        if (options?.awaitOldObserved === true) {
          yield* Deferred.await(ctx.updateOldReadyObserved!);
        }
      }),
    );
  },

  awaitBaselineLifecycleClosing(): StoryStep {
    return doStep("await baseline lifecycle stream closing", (state) =>
      Deferred.await(getStoryCtx(state).baselineClosing!),
    );
  },

  releaseBaselineLifecycleClosing(): StoryStep {
    return doStep("release baseline lifecycle close gate after reconnect", (state) =>
      Deferred.succeed(getStoryCtx(state).reconnectedGate!, undefined).pipe(Effect.asVoid),
    );
  },

  awaitResumeSubscribed(
    host: HostRef,
    options?: { readonly expectedRequestSockets?: ReadonlyArray<number> },
  ): StoryStep {
    return doStep(`await post-update lifecycle resume on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        yield* Deferred.await(ctx.updateResumeSubscribed!);
        if (options?.expectedRequestSockets !== undefined) {
          expect(ctx.updateRequestSockets).toEqual(options.expectedRequestSockets);
        }
      }),
    );
  },

  expectUpdateResuming(host: HostRef): StoryStep {
    return expectStep(`${host.environmentId} update enters resuming state`, (state) => {
      const { registry } = requireBooted(state);
      const ctx = getHostCtx(state, host);
      if (ctx.updateRaceWinner !== undefined) {
        expect(ctx.updateRaceWinner).toBe("observing");
      }
      expect(registry.get(serverUpdateStateAtom(host.environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
      });
    });
  },

  expectUpdateState(host: HostRef, expected: Record<string, unknown>): StoryStep {
    return expectStep(`${host.environmentId} update state`, (state) => {
      const { registry } = requireBooted(state);
      expect(registry.get(serverUpdateStateAtom(host.environmentId))).toMatchObject(expected);
    });
  },

  expectUpdateSucceeded(host: HostRef): StoryStep {
    return expectStep(`${host.environmentId} update succeeds and returns to idle`, (state) =>
      Effect.gen(function* () {
        const { registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const result = ctx.updateResult ?? (yield* Fiber.join(ctx.updateFiber!));
        expect(AsyncResult.isSuccess(result)).toBe(true);
        expect(registry.get(serverUpdateStateAtom(host.environmentId))).toEqual({ status: "idle" });
      }),
    );
  },

  expectUpdateFailed(
    host: HostRef,
    options?: {
      readonly assertNotObserving?: boolean;
      readonly allowInterruptIdle?: boolean;
      readonly trackMismatchMessage?: string;
      readonly exactState?: Record<string, unknown>;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} update fails`, (state) =>
      Effect.gen(function* () {
        const { registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        if (options?.assertNotObserving === true) {
          expect(ctx.updateRaceWinner).toBe("settled");
          expect(yield* Deferred.isDone(ctx.updateObserving!)).toBe(false);
        }
        const failure = ctx.updateResult ?? (yield* Fiber.join(ctx.updateFiber!));
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failedState = registry.get(serverUpdateStateAtom(host.environmentId));
        if (options?.exactState !== undefined) {
          expect(failedState).toEqual(options.exactState);
          return;
        }
        if (
          options?.allowInterruptIdle === true &&
          AsyncResult.isFailure(failure) &&
          Cause.hasInterruptsOnly(failure.cause)
        ) {
          // Socket teardown interrupts the in-flight stream before SocketCloseError propagates;
          // desktop-managed does not resume and interrupt-only exits reset to idle.
          expect(failedState).toEqual({ status: "idle" });
          return;
        }
        expect(failedState).toMatchObject({ status: "failed" });
        if (
          options?.trackMismatchMessage !== undefined &&
          AsyncResult.isFailure(failure) &&
          failedState.status === "failed"
        ) {
          const cause = Cause.squash(failure.cause);
          const marked = errorI18nMessage(cause);
          expect(marked).toHaveLength(2);
          expect(failedState.i18nMessage).toEqual(marked);
          expect(errorDisplayMessage(cause)).toBe(options.trackMismatchMessage);
          expect(serverUpdateFailureText(failedState)).toBe(options.trackMismatchMessage);
        }
      }),
    );
  },

  seedConfigCache(host: HostRef, overrides: Partial<ServerConfig>): StoryStep {
    return doStep(`seed serverConfigCache for ${host.environmentId}`, (state) => {
      const h = state.host(host);
      state.storage.serverConfigCache.set(
        host.environmentId,
        makeDefaultServerConfig(h.descriptor, overrides),
      );
    });
  },

  holdConfig(host: HostRef): StoryStep {
    return doStep(`hold initialConfig on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        const gate = yield* Deferred.make<void>();
        ctx.configGate = gate;
        state.host(host).setDeferInitialConfig(gate);
      }),
    );
  },

  releaseConfig(host: HostRef): StoryStep {
    return doStep(`release initialConfig on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        state.host(host).setDeferInitialConfig(null);
        if (ctx.configGate !== undefined) {
          yield* Deferred.succeed(ctx.configGate, undefined);
          ctx.configGate = undefined;
        }
        yield* state.awaitState(host.environmentId, (s) => s.phase === "connected");
      }),
    );
  },

  mountConfig(hosts: HostRef | ReadonlyArray<HostRef>): StoryStep {
    const list = Array.isArray(hosts) ? hosts : [hosts];
    return doStep(
      `mount config projection on ${list.map((h) => h.environmentId).join(", ")}`,
      (state) =>
        Effect.gen(function* () {
          const { atoms, registry } = requireBooted(state);
          for (const host of list) {
            yield* AtomRegistry.mount(
              registry,
              atoms.configProjection({ environmentId: host.environmentId, input: {} }),
            );
            yield* AtomRegistry.mount(registry, atoms.configValueAtom(host.environmentId));
          }
        }),
    );
  },

  awaitLiveConfig(host: HostRef): StoryStep {
    return doStep(`await live config on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        yield* awaitLiveConfigImpl(registry, atoms, host.environmentId);
      }),
    );
  },

  expectConfigProjection(
    host: HostRef,
    expected: { readonly source: "cache" | "live"; readonly keybindingsConfigPath?: string },
  ): StoryStep {
    return expectStep(`${host.environmentId} config projection is ${expected.source}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const projection = atoms.configProjection({ environmentId: host.environmentId, input: {} });
        const result = yield* awaitAtom(
          registry,
          projection,
          (r) => AsyncResult.isSuccess(r) && r.value.source === expected.source,
        );
        if (expected.keybindingsConfigPath !== undefined) {
          expect(AsyncResult.getOrThrow(result).config.keybindingsConfigPath).toBe(
            expected.keybindingsConfigPath,
          );
        }
      }),
    );
  },

  expectConfigSaves(
    count: number,
    cached?: {
      readonly host: HostRef;
      readonly keybindingsConfigPath?: string;
      readonly provider0?: Record<string, unknown>;
    },
  ): StoryStep {
    return expectStep(`serverConfigSaves === ${count}`, (state) => {
      expect(state.storage.counters.serverConfigSaves).toBe(count);
      if (cached !== undefined) {
        const entry = state.storage.serverConfigCache.get(cached.host.environmentId);
        if (cached.keybindingsConfigPath !== undefined) {
          expect(entry?.keybindingsConfigPath).toBe(cached.keybindingsConfigPath);
        }
        if (cached.provider0 !== undefined) {
          expect(entry?.providers[0]).toMatchObject(cached.provider0);
        }
      }
    });
  },

  expectCachedConfig(
    host: HostRef,
    label: string,
    check: (cached: ServerConfig | undefined) => void,
  ): StoryStep {
    return expectStep(`${host.environmentId} cached config: ${label}`, (state) => {
      check(state.storage.serverConfigCache.get(host.environmentId));
    });
  },

  enableProviderRefresh(host: HostRef): StoryStep {
    return doStep(`enable serverRefreshProviders on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      const ctx = getHostCtx(state, host);
      h.setRpcHandler(WS_METHODS.serverRefreshProviders, ({ socket, request }) =>
        Effect.sync(() => {
          decodeRefreshProvidersInput(request.payload);
          socket.sendExitSuccess(
            request.id,
            encodeProviderUpdated({ providers: ctx.nextRefreshProviders }),
          );
        }),
      );
    });
  },

  refreshProvider(
    host: HostRef,
    input: { readonly instanceId: string; readonly cwd?: string },
    returnedProvider: ServerConfig["providers"][number],
  ): StoryStep {
    return doStep(`refresh provider ${input.instanceId} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        ctx.nextRefreshProviders = [returnedProvider];
        yield* executeCommand(
          `refreshProviders(${input.instanceId})`,
          registry,
          atoms.refreshProviders,
          {
            environmentId: host.environmentId,
            input: {
              instanceId: ProviderInstanceId.make(input.instanceId),
              ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            },
          },
        );
      }),
    );
  },

  pushConfigSnapshot(host: HostRef, update: (current: ServerConfig) => ServerConfig): StoryStep {
    return doStep(`push ServerConfig snapshot on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      const next = update(h.serverConfig);
      h.serverConfig = next;
      h.pushServerConfig({ version: 1, type: "snapshot", config: next });
    });
  },

  pushSettings(
    host: HostRef,
    nextOrUpdate: ServerSettings | ((current: ServerSettings) => ServerSettings),
  ): StoryStep {
    return doStep(`push settingsUpdated on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const h = state.host(host);
        const next =
          typeof nextOrUpdate === "function" ? nextOrUpdate(h.serverConfig.settings) : nextOrUpdate;
        h.serverConfig = { ...h.serverConfig, settings: next };
        h.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings: next } });
        yield* awaitAtom(
          registry,
          atoms.settingsValueAtom(host.environmentId),
          (current) => current !== null && sameServerSettings(current, next),
        );
      }),
    );
  },

  expectConfig(
    host: HostRef,
    label: string,
    check: (config: ServerConfig) => void,
    options?: { readonly awaitPredicate?: (config: ServerConfig) => boolean },
  ): StoryStep {
    return expectStep(`${host.environmentId} config: ${label}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const config = yield* awaitAtom(
          registry,
          atoms.configValueAtom(host.environmentId),
          (cfg) =>
            cfg !== null && (options?.awaitPredicate === undefined || options.awaitPredicate(cfg)),
        );
        if (config === null) {
          throw new Error(`Expected non-null ServerConfig for ${host.environmentId}`);
        }
        check(config);
      }),
    );
  },

  enableQueuedLifecycle(host: HostRef): StoryStep {
    return doStep(`enable queued subscribeServerLifecycle on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        ctx.lifecycleSubscribeCalls = 0;
        ctx.lifecycleSubs = [
          {
            queue: yield* Queue.unbounded<ServerLifecycleStreamEventType>(),
            subscribed: yield* Deferred.make<void>(),
          },
          {
            queue: yield* Queue.unbounded<ServerLifecycleStreamEventType>(),
            subscribed: yield* Deferred.make<void>(),
          },
        ];

        h.setRpcHandler(WS_METHODS.subscribeServerLifecycle, ({ socket, request, interrupted }) =>
          Effect.gen(function* () {
            const index = ctx.lifecycleSubscribeCalls;
            ctx.lifecycleSubscribeCalls += 1;
            const sub = ctx.lifecycleSubs[index];
            if (sub === undefined) {
              yield* Deferred.await(interrupted);
              return;
            }
            yield* Deferred.succeed(sub.subscribed, undefined);
            yield* Effect.raceFirst(
              Deferred.await(interrupted),
              Effect.forever(
                Queue.take(sub.queue).pipe(
                  Effect.tap((event) =>
                    Effect.sync(() => {
                      socket.sendChunk(request.id, [encodeLifecycleEvent(event)]);
                    }),
                  ),
                ),
              ),
            );
          }),
        );
      }),
    );
  },

  mountLifecycleAtoms(host: HostRef): StoryStep {
    return doStep(`mount welcome/updateOutcome/migration on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const target = { environmentId: host.environmentId, input: {} };
        const welcomeAtom = atoms.welcome(target);
        yield* AtomRegistry.mount(registry, welcomeAtom);
        yield* AtomRegistry.mount(registry, atoms.updateOutcome(target));
        yield* AtomRegistry.mount(registry, atoms.legacyThreadMigration(target));
        ctx.welcomeNotifications = 0;
        const unwatch = registry.subscribe(welcomeAtom, () => {
          ctx.welcomeNotifications += 1;
        });
        yield* Effect.addFinalizer(() => Effect.sync(unwatch));
      }),
    );
  },

  awaitLifecycleSubscribed(host: HostRef, subNumber: number): StoryStep {
    return expectStep(
      `${host.environmentId} opened lifecycle subscription #${subNumber}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = getHostCtx(state, host);
          const sub = ctx.lifecycleSubs[subNumber - 1]!;
          yield* Deferred.await(sub.subscribed);
          expect(ctx.lifecycleSubscribeCalls).toBe(subNumber);
        }),
    );
  },

  pushLifecycleEvent(
    host: HostRef,
    subNumber: number,
    build: (descriptor: ExecutionEnvironmentDescriptor) => ServerLifecycleStreamEventType,
  ): StoryStep {
    return doStep(`push lifecycle event on ${host.environmentId} sub #${subNumber}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        const sub = ctx.lifecycleSubs[subNumber - 1]!;
        yield* Queue.offer(sub.queue, build(h.descriptor));
      }),
    );
  },

  expectWelcome(
    host: HostRef,
    buildExpected: (descriptor: ExecutionEnvironmentDescriptor) => ServerLifecycleWelcomePayload,
  ): StoryStep {
    return expectStep(`${host.environmentId} welcome payload`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        const expected = buildExpected(h.descriptor);
        const welcomeAtom = atoms.welcome({ environmentId: host.environmentId, input: {} });
        const result = yield* awaitAtom(
          registry,
          welcomeAtom,
          (r) => AsyncResult.isSuccess(r) && r.value.cwd === expected.cwd,
        );
        expect(AsyncResult.getOrElse(result, () => null)).toEqual(expected);
        ctx.welcomeNotificationSnapshot = ctx.welcomeNotifications;
      }),
    );
  },

  expectUpdateOutcome(host: HostRef, expected: ServerSelfUpdateOutcome): StoryStep {
    return expectStep(`${host.environmentId} updateOutcome`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const outcomeAtom = atoms.updateOutcome({ environmentId: host.environmentId, input: {} });
        const result = yield* awaitAtom(
          registry,
          outcomeAtom,
          (r) => AsyncResult.isSuccess(r) && r.value.id === expected.id,
        );
        expect(AsyncResult.getOrElse(result, () => null)).toEqual(expected);
      }),
    );
  },

  expectLegacyThreadMigration(
    host: HostRef,
    expected: ServerLifecycleLegacyThreadMigrationPayload,
  ): StoryStep {
    return expectStep(`${host.environmentId} legacyThreadMigration`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const migrationAtom = atoms.legacyThreadMigration({
          environmentId: host.environmentId,
          input: {},
        });
        const result = yield* awaitAtom(
          registry,
          migrationAtom,
          (r) => AsyncResult.isSuccess(r) && r.value.totalThreadCount === expected.totalThreadCount,
        );
        expect(AsyncResult.getOrElse(result, () => null)).toEqual(expected);
      }),
    );
  },

  expectWelcomeQuiet(host: HostRef, options?: { readonly subscribeCalls?: number }): StoryStep {
    return expectStep(`${host.environmentId} welcome notifications unchanged`, (state) => {
      const ctx = getHostCtx(state, host);
      expect(ctx.welcomeNotifications).toBe(ctx.welcomeNotificationSnapshot);
      if (options?.subscribeCalls !== undefined) {
        expect(ctx.lifecycleSubscribeCalls).toBe(options.subscribeCalls);
      }
    });
  },

  enableHostResources(host: HostRef): StoryStep {
    return doStep(`enable serverGetHostResources on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      const ctx = getHostCtx(state, host);
      ctx.hostResourceReads = 0;
      h.setRpcHandler(WS_METHODS.serverGetHostResources, ({ socket, request }) =>
        Effect.sync(() => {
          socket.sendExitSuccess(
            request.id,
            encodeHostResources({
              sampledAt: ctx.hostResourceReads++,
              cpuUtilization: 0.25,
              cpuCount: 8,
              availableMemoryBytes: 8_000,
              totalMemoryBytes: 16_000,
            }),
          );
        }),
      );
    });
  },

  mountHostResources(host: HostRef): StoryStep {
    return doStep(`mount liveHostResources on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const live = atoms.liveHostResources({ environmentId: host.environmentId, input: {} });
        const unmount = registry.mount(live);
        ctx.unmountHostResources = unmount;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ctx.unmountHostResources?.();
            ctx.unmountHostResources = undefined;
          }),
        );
      }),
    );
  },

  unmountHostResources(host: HostRef): StoryStep {
    return doStep(`unmount liveHostResources on ${host.environmentId}`, (state) => {
      const ctx = getHostCtx(state, host);
      ctx.unmountHostResources?.();
      ctx.unmountHostResources = undefined;
    });
  },

  expectHostResources(
    host: HostRef,
    expected: { readonly sampledAt?: number; readonly reads: number },
  ): StoryStep {
    return expectStep(`${host.environmentId} host resources (reads=${expected.reads})`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        if (expected.sampledAt !== undefined) {
          const live = atoms.liveHostResources({ environmentId: host.environmentId, input: {} });
          const sample = yield* awaitAtomSuccess(
            registry,
            live,
            (v) => v.sampledAt === expected.sampledAt,
          );
          expect(sample.sampledAt).toBe(expected.sampledAt);
        }
        expect(ctx.hostResourceReads).toBe(expected.reads);
      }),
    );
  },

  enableMcpAndTools(host: HostRef): StoryStep {
    return doStep(`enable MCP & tools RPC handlers on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      const ctx = getHostCtx(state, host);
      ctx.toolsCalls = 0;
      ctx.gatewayCalls = 0;
      ctx.iconCalls = 0;

      h.setRpcHandler(WS_METHODS.toolsList, ({ socket, request }) =>
        Effect.sync(() => {
          ctx.toolsCalls += 1;
          socket.sendExitSuccess(request.id, encodeToolsList({ mcpServers: [], skills: [] }));
        }),
      );
      h.setRpcHandler(WS_METHODS.mcpGatewayServers, ({ socket, request }) =>
        Effect.sync(() => {
          ctx.gatewayCalls += 1;
          socket.sendExitSuccess(
            request.id,
            encodeMcpGatewayServers({ enabled: true, servers: [] }),
          );
        }),
      );
      h.setRpcHandler(WS_METHODS.mcpServerIcons, ({ socket, request }) =>
        Effect.sync(() => {
          ctx.iconCalls += 1;
          socket.sendExitSuccess(request.id, encodeMcpServerIcons({ icons: {} }));
        }),
      );
      h.setRpcHandler(WS_METHODS.mcpGatewaySignInComplete, ({ socket, request }) =>
        Effect.sync(() => {
          socket.sendExitSuccess(
            request.id,
            encodeMcpSignInComplete({ signedInAt: "2026-09-01T00:00:00.000Z" }),
          );
        }),
      );
    });
  },

  mountMcpAndTools(host: HostRef): StoryStep {
    return doStep(`mount toolsList, mcpGatewayServers, and mcpServerIcons`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const target = { environmentId: host.environmentId, input: {} };
        const toolsAtom = atoms.toolsList(target);
        const gatewayAtom = atoms.mcpGatewayServers(target);
        const iconsAtom = atoms.mcpServerIcons(target);

        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.mount(registry, iconsAtom);
        ctx.unmountMcpGateway = registry.mount(gatewayAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ctx.unmountMcpGateway?.();
            ctx.unmountMcpGateway = undefined;
          }),
        );

        yield* awaitAtomSuccess(registry, toolsAtom);
        yield* awaitAtomSuccess(registry, gatewayAtom);
        yield* awaitAtomSuccess(registry, iconsAtom);
      }),
    );
  },

  awaitMcpAtoms(host: HostRef, ...which: ReadonlyArray<"tools" | "gateway" | "icons">): StoryStep {
    return doStep(`await ${which.join(", ")} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const target = { environmentId: host.environmentId, input: {} };
        for (const kind of which) {
          if (kind === "tools") yield* awaitAtomSuccess(registry, atoms.toolsList(target));
          else if (kind === "gateway")
            yield* awaitAtomSuccess(registry, atoms.mcpGatewayServers(target));
          else yield* awaitAtomSuccess(registry, atoms.mcpServerIcons(target));
        }
      }),
    );
  },

  expectMcpCalls(
    host: HostRef,
    expected: { readonly tools?: number; readonly gateway?: number; readonly icons?: number },
  ): StoryStep {
    return expectStep(`${host.environmentId} MCP/tools RPC call counts`, (state) => {
      const ctx = getHostCtx(state, host);
      if (expected.tools !== undefined) expect(ctx.toolsCalls).toBe(expected.tools);
      if (expected.gateway !== undefined) expect(ctx.gatewayCalls).toBe(expected.gateway);
      if (expected.icons !== undefined) expect(ctx.iconCalls).toBe(expected.icons);
    });
  },

  completeMcpSignIn(
    host: HostRef,
    input: { readonly server: string; readonly callbackUrl: string },
  ): StoryStep {
    return doStep(`complete MCP sign-in for ${input.server}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        yield* executeCommand(
          `mcpGatewaySignInComplete(${input.server})`,
          registry,
          atoms.mcpGatewaySignInComplete,
          {
            environmentId: host.environmentId,
            input,
          },
        );
      }),
    );
  },

  bumpMcpGatewayRevision(host: HostRef): StoryStep {
    return doStep(`bump MCP gateway revision on ${host.environmentId}`, (state) => {
      const { registry } = requireBooted(state);
      bumpMcpGatewayRevision(registry, host.environmentId);
    });
  },

  unmountMcpGateway(host: HostRef): StoryStep {
    return doStep(`unmount mcpGatewayServers on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        ctx.unmountMcpGateway?.();
        ctx.unmountMcpGateway = undefined;
        yield* flushMicrotasks;
      }),
    );
  },

  remountMcpGateway(host: HostRef): StoryStep {
    return doStep(`remount mcpGatewayServers on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const gatewayAtom = atoms.mcpGatewayServers({
          environmentId: host.environmentId,
          input: {},
        });
        ctx.unmountMcpGateway = registry.mount(gatewayAtom);
        yield* awaitAtomSuccess(registry, gatewayAtom);
      }),
    );
  },

  configureHistory(
    host: HostRef,
    kind: HistoryAtomKind,
    options: {
      readonly baseIso: string;
      readonly responses: ReadonlyArray<HistoryResponseSpec>;
    },
  ): StoryStep {
    return doStep(`configure ${kind} responses on ${host.environmentId}`, (state) => {
      const h = state.host(host);
      const ctx = getHostCtx(state, host);
      const baseMs = Date.parse(options.baseIso);
      const method =
        kind === "resourceTelemetryHistory"
          ? WS_METHODS.serverGetResourceTelemetryHistory
          : WS_METHODS.serverGetProcessResourceHistory;

      ctx.historyRequests = [];

      h.setRpcHandler(method, ({ socket, request }) =>
        Effect.sync(() => {
          const decoded =
            kind === "resourceTelemetryHistory"
              ? decodeTelemetryHistoryInput(request.payload)
              : decodeProcessHistoryInput(request.payload);
          ctx.historyRequests.push(decoded);
          const spec =
            options.responses[
              Math.min(ctx.historyRequests.length - 1, options.responses.length - 1)
            ]!;
          const base = {
            readAt: DateTime.makeUnsafe(baseMs + spec.readAtOffsetMs),
            windowMs: 60_000,
            bucketMs: 10_000,
            sampleIntervalMs: 1_000,
            retainedSampleCount: spec.retainedSampleCount,
            topProcesses: [],
            ...(spec.incremental === undefined ? {} : { incremental: spec.incremental }),
          };
          const payload =
            kind === "resourceTelemetryHistory"
              ? encodeTelemetryHistory({
                  ...base,
                  buckets: spec.buckets.map(([s, e, cpu]) => ({
                    ...makeHistoryBucket(baseMs, s, e, cpu),
                    ioReadBytes: 0,
                    ioWriteBytes: 0,
                  })),
                  health: TELEMETRY_HEALTH,
                })
              : encodeProcessHistory({
                  ...base,
                  totalCpuSecondsApprox: 1,
                  buckets: spec.buckets.map(([s, e, cpu]) => makeHistoryBucket(baseMs, s, e, cpu)),
                  error: Option.none(),
                });
          socket.sendExitSuccess(request.id, payload);
        }),
      );
    });
  },

  mountHistory(
    host: HostRef,
    kind: HistoryAtomKind,
    input: { readonly windowMs: number; readonly bucketMs: number },
  ): StoryStep {
    return doStep(`mount ${kind} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const unmount =
          kind === "resourceTelemetryHistory"
            ? registry.mount(
                atoms.resourceTelemetryHistory({ environmentId: host.environmentId, input }),
              )
            : registry.mount(
                atoms.processResourceHistory({ environmentId: host.environmentId, input }),
              );
        ctx.unmountHistory = unmount;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ctx.unmountHistory?.();
            ctx.unmountHistory = undefined;
          }),
        );
      }),
    );
  },

  unmountHistory(host: HostRef): StoryStep {
    return doStep(`unmount history atom on ${host.environmentId}`, (state) => {
      const ctx = getHostCtx(state, host);
      ctx.unmountHistory?.();
      ctx.unmountHistory = undefined;
    });
  },

  expectHistory(
    host: HostRef,
    kind: HistoryAtomKind,
    input: { readonly windowMs: number; readonly bucketMs: number },
    expected: {
      readonly awaitFirstCpu?: number;
      readonly avgCpu: ReadonlyArray<number>;
      readonly firstStartedAtMs?: number;
      readonly incremental?: boolean;
      readonly requests: ReadonlyArray<HistoryRequestRecord>;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} ${kind} buckets and requests`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const predicate =
          expected.awaitFirstCpu === undefined
            ? undefined
            : (v: { readonly buckets: ReadonlyArray<{ readonly avgCpuPercent: number }> }) =>
                v.buckets[0]?.avgCpuPercent === expected.awaitFirstCpu;
        const value =
          kind === "resourceTelemetryHistory"
            ? yield* awaitAtomSuccess(
                registry,
                atoms.resourceTelemetryHistory({ environmentId: host.environmentId, input }),
                predicate,
              )
            : yield* awaitAtomSuccess(
                registry,
                atoms.processResourceHistory({ environmentId: host.environmentId, input }),
                predicate,
              );
        expect(ctx.historyRequests).toEqual(expected.requests);
        expect(value.buckets.map((b) => b.avgCpuPercent)).toEqual(expected.avgCpu);
        if (expected.incremental !== undefined) {
          expect(value.incremental).toBe(expected.incremental);
        }
        if (expected.firstStartedAtMs !== undefined) {
          expect(DateTime.toEpochMillis(value.buckets[0]!.startedAt)).toBe(
            expected.firstStartedAtMs,
          );
        }
      }),
    );
  },

  enableRefreshUsageRates(host: HostRef, pricing: UsagePricing): StoryStep {
    return doStep(`enable serverRefreshUsageRates on ${host.environmentId}`, (state) => {
      state.host(host).setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
        Effect.sync(() => {
          socket.sendExitSuccess(request.id, encodeUsagePricing(pricing));
        }),
      );
    });
  },

  refreshUsageRates(host: HostRef): StoryStep {
    return doStep(`refresh usage rates on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        yield* executeCommand("refreshUsageRates", registry, atoms.refreshUsageRates, {
          environmentId: host.environmentId,
          input: {},
        });
      }),
    );
  },

  configureUsageSummary(host: HostRef, mode: UsageHandlerMode): StoryStep {
    return doStep(`configure usage summary (${mode.kind}) on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const h = state.host(host);
        const ctx = getHostCtx(state, host);
        ctx.usageRequests = [];
        ctx.usageIncludeRefreshingSource = false;

        if (mode.kind === "interruptFirst") {
          const started = yield* Deferred.make<void>();
          const interruptedObserved = yield* Deferred.make<void>();
          ctx.usageStarted = started;
          ctx.usageRelease = undefined;
          ctx.usageInterruptedObserved = interruptedObserved;

          h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              const input = decodeUsageSummaryInput(request.payload);
              ctx.usageRequests.push(input);
              if (ctx.usageRequests.length === 1) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(interrupted).pipe(
                  Effect.ensuring(Deferred.succeed(interruptedObserved, undefined)),
                );
                return;
              }
              const price =
                h.serverConfig.settings.usagePriceOverrides["custom-model"]
                  ?.inputCostPerMillionTokens ?? 0;
              socket.sendExitSuccess(
                request.id,
                encodeUsageSummary(makeUsageSummary(input, price)),
              );
            }),
          );
          return;
        }

        if (mode.kind === "gatedFirst") {
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let gateNext = true;
          ctx.usageStarted = started;
          ctx.usageRelease = release;
          ctx.usageInterruptedObserved = undefined;

          h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
            Effect.gen(function* () {
              const input = decodeUsageSummaryInput(request.payload);
              ctx.usageRequests.push(input);
              if (gateNext) {
                gateNext = false;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              const sources = ctx.usageIncludeRefreshingSource
                ? [
                    {
                      ...cursorSource(input.awaitRefresh !== true),
                      ...(input.provisional === true ? { scannedFiles: 0 } : {}),
                    },
                  ]
                : [];
              socket.sendExitSuccess(
                request.id,
                encodeUsageSummary(makeUsageSummary(input, 0, { sources })),
              );
            }),
          );
          return;
        }

        ctx.usageStarted = undefined;
        ctx.usageRelease = undefined;
        ctx.usageInterruptedObserved = undefined;

        if (mode.kind === "scripted") {
          h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeUsageSummaryInput(request.payload);
              ctx.usageRequests.push(input);
              const reply = mode.respond(input, ctx.usageRequests.length);
              socket.sendExitSuccess(request.id, encodeUsageSummary(reply));
            }),
          );
          return;
        }

        if (mode.kind === "failAwaitRefresh") {
          h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeUsageSummaryInput(request.payload);
              ctx.usageRequests.push(input);
              if (input.awaitRefresh === true) {
                socket.sendExitFail(
                  request.id,
                  encodeUsageReadError(
                    new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" }),
                  ),
                );
                return;
              }
              const price =
                h.serverConfig.settings.usagePriceOverrides["custom-model"]
                  ?.inputCostPerMillionTokens ?? 0;
              socket.sendExitSuccess(
                request.id,
                encodeUsageSummary(
                  makeUsageSummary(input, price, {
                    sources: [
                      {
                        ...cursorSource(true),
                        ...(input.provisional === true ? { scannedFiles: 0 } : {}),
                      },
                    ],
                  }),
                ),
              );
            }),
          );
          return;
        }

        h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
          Effect.sync(() => {
            const input = decodeUsageSummaryInput(request.payload);
            ctx.usageRequests.push(input);
            socket.sendExitSuccess(
              request.id,
              encodeUsageSummary(makeUsageSummary(input, mode.price)),
            );
          }),
        );
      }),
    );
  },

  setUsageRefreshingSource(host: HostRef, enabled: boolean): StoryStep {
    return doStep(`set usage refreshing source=${enabled} on ${host.environmentId}`, (state) => {
      getHostCtx(state, host).usageIncludeRefreshingSource = enabled;
    });
  },

  mountUsageSummary(host: HostRef, input: UsageSummaryInput): StoryStep {
    return doStep(`mount usageSummary on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const { atoms, registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const query = atoms.usageSummary({ environmentId: host.environmentId, input });
        ctx.usageQueryAtom = query;
        ctx.unmountUsage = registry.mount(query);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ctx.unmountUsage?.();
            ctx.unmountUsage = undefined;
          }),
        );
      }),
    );
  },

  unmountUsageSummary(host: HostRef): StoryStep {
    return doStep(`unmount usageSummary on ${host.environmentId}`, (state) => {
      const ctx = getHostCtx(state, host);
      ctx.unmountUsage?.();
      ctx.unmountUsage = undefined;
    });
  },

  refreshUsageSummary(host: HostRef): StoryStep {
    return doStep(`refresh usageSummary on ${host.environmentId}`, (state) => {
      const { registry } = requireBooted(state);
      const ctx = getHostCtx(state, host);
      registry.refresh(ctx.usageQueryAtom!);
    });
  },

  awaitUsageRequestStarted(host: HostRef): StoryStep {
    return doStep(`await usage RPC started on ${host.environmentId}`, (state) =>
      Deferred.await(getHostCtx(state, host).usageStarted!),
    );
  },

  releaseUsageRequest(host: HostRef): StoryStep {
    return doStep(`release gated usage RPC on ${host.environmentId}`, (state) =>
      Deferred.succeed(getHostCtx(state, host).usageRelease!, undefined).pipe(Effect.asVoid),
    );
  },

  awaitUsageInterrupted(
    host: HostRef,
    options?: { readonly expectedRequests?: number },
  ): StoryStep {
    return expectStep(`usage RPC interrupted on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostCtx(state, host);
        yield* Deferred.await(ctx.usageInterruptedObserved!);
        if (options?.expectedRequests !== undefined) {
          expect(ctx.usageRequests.length).toBe(options.expectedRequests);
        }
      }),
    );
  },

  rememberUsageCounters(host: HostRef): StoryStep {
    return doStep(`remember usage counters on ${host.environmentId}`, (state) => {
      const ctx = getHostCtx(state, host);
      ctx.usageRequestCountSnapshot = ctx.usageRequests.length;
      ctx.queryCacheSizeSnapshot = state.storage.queryCache.size;
    });
  },

  expectUsageSummary(
    host: HostRef,
    label: string,
    check: (
      summary: UsageSummary,
      helpers: {
        readonly requests: ReadonlyArray<UsageSummaryInput>;
        readonly newRequests: ReadonlyArray<UsageSummaryInput>;
        readonly queryCacheDelta: number;
        readonly isSuccess: boolean;
      },
    ) => void,
    options?: {
      readonly awaitCached?: boolean;
      readonly awaitMinRequests?: number;
      readonly awaitAdditionalRequests?: number;
      readonly awaitPredicate?: (summary: UsageSummary) => boolean;
      readonly yieldAfter?: boolean;
    },
  ): StoryStep {
    return expectStep(`${host.environmentId} usage summary: ${label}`, (state) =>
      Effect.gen(function* () {
        const { registry } = requireBooted(state);
        const ctx = getHostCtx(state, host);
        const query = ctx.usageQueryAtom!;
        let summary: UsageSummary;
        if (options?.awaitCached === true) {
          const cached = yield* awaitAtom(registry, query, AsyncResult.isSuccess);
          summary = AsyncResult.getOrThrow(cached);
        } else {
          const minReqs =
            options?.awaitMinRequests ??
            (options?.awaitAdditionalRequests === undefined
              ? undefined
              : ctx.usageRequestCountSnapshot + options.awaitAdditionalRequests);
          summary = yield* awaitAtomSuccess(
            registry,
            query,
            (v) =>
              (minReqs === undefined || ctx.usageRequests.length >= minReqs) &&
              (options?.awaitPredicate === undefined || options.awaitPredicate(v)),
          );
        }
        if (options?.yieldAfter === true) {
          yield* Effect.yieldNow;
        }
        check(summary, {
          requests: ctx.usageRequests,
          newRequests: ctx.usageRequests.slice(ctx.usageRequestCountSnapshot),
          queryCacheDelta: state.storage.queryCache.size - ctx.queryCacheSizeSnapshot,
          isSuccess: AsyncResult.isSuccess(registry.get(query)),
        });
      }),
    );
  },

  expectUsageRequests(
    host: HostRef,
    label: string,
    check: (requests: ReadonlyArray<UsageSummaryInput>) => void,
  ): StoryStep {
    return expectStep(`${host.environmentId} usage requests: ${label}`, (state) => {
      check(getHostCtx(state, host).usageRequests);
    });
  },
};
