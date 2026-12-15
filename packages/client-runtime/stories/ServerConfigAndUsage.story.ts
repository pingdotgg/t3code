import {
  AgentToolsList,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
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
  UsageLimitSourceId,
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
  WS_METHODS,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleStreamEvent as ServerLifecycleStreamEventType,
  type ServerLifecycleStreamReadyEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  type UsageSource,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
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
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { errorDisplayMessage, errorI18nMessage } from "../src/errors/translatable.ts";
import { EnvironmentRpcSubscriptionObserver } from "../src/rpc/client.ts";
import { bumpMcpGatewayRevision } from "../src/state/mcpGatewayRevision.ts";
import { runAtomCommand } from "../src/state/runtime.ts";
import {
  createServerEnvironmentAtoms,
  serverUpdateFailureText,
  serverUpdateStateAtom,
} from "../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import { makeDefaultServerConfig } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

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

const makeProvider = (
  instanceId: string,
  driver: string,
  overrides: Partial<ServerConfig["providers"][number]> = {},
): ServerConfig["providers"][number] => ({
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
});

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

const makeServerAtoms = Effect.fn("ServerStory.makeServerAtoms")(function* (
  state: Story.ClientStoryState,
  options?: Omit<Parameters<typeof createServerEnvironmentAtoms>[1], "initialConfigValueAtom">,
  extraLayer?: Layer.Layer<never>,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const baseLayer = Layer.mergeAll(
    state.runtimeLayer(),
    Layer.succeed(Clock.Clock, clock),
    Layer.succeed(Scheduler.Scheduler, scheduler),
    ...(extraLayer === undefined ? [] : [extraLayer]),
  );
  const atomRuntime = Atom.runtime(baseLayer);
  const sessions = createEnvironmentSessionAtoms(atomRuntime);
  const atoms = createServerEnvironmentAtoms(atomRuntime, {
    ...options,
    initialConfigValueAtom: sessions.initialConfigValueAtom,
  });
  return { atomRuntime, sessions, atoms };
});

const makeScopedRegistry = (options?: Parameters<typeof AtomRegistry.make>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose()),
  );

const awaitAtomMatch = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
) =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const awaitLiveConfig = Effect.fn("ServerStory.awaitLiveConfig")(function* (
  registry: AtomRegistry.AtomRegistry,
  atoms: ReturnType<typeof createServerEnvironmentAtoms>,
  environmentId: EnvironmentId,
  predicate: (config: ServerConfig) => boolean = () => true,
) {
  yield* AtomRegistry.mount(registry, atoms.configProjection({ environmentId, input: {} }));
  yield* AtomRegistry.mount(registry, atoms.configValueAtom(environmentId));
  yield* awaitAtomMatch(
    registry,
    atoms.configProjection({ environmentId, input: {} }),
    (result) =>
      AsyncResult.isSuccess(result) &&
      result.value.source === "live" &&
      predicate(result.value.config),
  );
  return yield* awaitAtomMatch(
    registry,
    atoms.configValueAtom(environmentId),
    (config): config is ServerConfig => config !== null && predicate(config),
  );
});

const settledSummary = <E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
) =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && !result.waiting
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const waitForUsageCost = <E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
  cost: number,
) =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(
      (result) =>
        AsyncResult.isSuccess(result) &&
        !result.waiting &&
        result.value.buckets[0]?.costUsd === cost,
    ),
    Stream.runHead,
  );

const USAGE_INPUT: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-04"),
  timeZone: "UTC",
};

const TEST_PRICING: UsagePricing = {
  status: "unavailable",
  source: "test",
  fetchedAt: null,
  knownModels: 0,
};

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
  sources: ReadonlyArray<UsageSource> = [],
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
  sources: [...sources],
  pricing: TEST_PRICING,
  scanDurationMs: 0,
});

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

const forkServerUpdateCommand = (
  registry: AtomRegistry.AtomRegistry,
  atoms: ReturnType<typeof createServerEnvironmentAtoms>,
  environmentId: EnvironmentId,
  targetVersion: string,
) =>
  Effect.promise((signal) =>
    runAtomCommand(
      registry,
      atoms.updateServer,
      { environmentId, input: { targetVersion } },
      { reportFailure: false, reportDefect: false, signal },
    ),
  ).pipe(Effect.forkChild);

const UNCOMMITTED_RESUME = {
  status: "failed",
  stage: "resuming",
  fromVersion: "0.0.30",
  targetVersion: "0.0.31",
  message: "The service launcher resumed without committing the requested server version.",
} as const;

describe("Spec: Server Config, Lifecycle, Updates, Telemetry, MCP/Tools, and Usage", () => {
  describe("accepted server update recovery", () => {
    it.effect.each([
      { loss: "interrupt", resumes: true },
      { loss: "socket", resumes: true },
      { loss: "server_error", resumes: false },
      { loss: "track_mismatch", method: "desktop-managed", resumes: false },
      { loss: "track_mismatch", method: "desktop-managed", unary: true, resumes: false },
      { loss: "no_progress", resumes: false },
      { loss: "cancel", resumes: false },
      { loss: "socket", method: "respawn", resumes: true },
      { loss: "socket", method: "desktop-managed", resumes: false },
    ] as const)("handles $loss with $method, unary=$unary and recovery=$resumes", (scenario) => {
      const { loss, resumes } = scenario;
      const method = "method" in scenario ? scenario.method : "boot-service";
      const unary = "unary" in scenario;
      const host = Story.Host.define(`env-update-${loss}-${method}-${unary ? "unary" : "stream"}`, {
        label: "Update Host",
        httpBaseUrl: "https://update.example.test",
        serverVersion: "0.0.30",
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          serverSelfUpdate: method,
          serverSelfUpdateProgress: !unary,
        },
      });
      const story = Story.make({
        name: `server-update-recovery-${loss}-${method}`,
        hosts: [host],
      });

      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("exercise server update recovery over real WS RPC", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const observing = yield* Deferred.make<void>();
            const oldReadyObserved = yield* Deferred.make<void>();
            const readyEvents = yield* Queue.unbounded<ServerLifecycleStreamReadyEvent>();
            const progressSent = yield* Deferred.make<void>();
            const releasePostProgress = yield* Deferred.make<void>();
            const cancelObserved = yield* Deferred.make<void>();
            let requested = false;

            h.setRpcHandler(
              WS_METHODS.subscribeServerLifecycle,
              ({ socket, request, interrupted }) =>
                Effect.gen(function* () {
                  if (!requested) {
                    socket.sendChunk(request.id, [
                      encodeLifecycleEvent(makeReadyEvent(h.descriptor, "0.0.30")),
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
                            if (event.payload.environment.serverVersion === "0.0.30") {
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
                  if (loss === "no_progress") {
                    socket.sendExitSuccess(request.id, null);
                    return;
                  }
                  socket.sendChunk(request.id, [
                    encodeUpdateProgress({ type: "progress", stage: "installing" }),
                  ]);
                  yield* Deferred.succeed(progressSent, undefined);
                  if (loss === "cancel") {
                    yield* Deferred.await(interrupted).pipe(
                      Effect.ensuring(Deferred.succeed(cancelObserved, undefined)),
                    );
                    return;
                  }
                  yield* Deferred.await(releasePostProgress);
                  if (loss === "interrupt") {
                    socket.sendExitInterrupt(request.id);
                    return;
                  }
                  if (loss === "server_error") {
                    socket.sendExitFail(
                      request.id,
                      encodeUpdateError(
                        new ServerSelfUpdateError({ reason: "Archive verification failed." }),
                      ),
                    );
                    return;
                  }
                  if (loss === "track_mismatch") {
                    socket.sendExitFail(request.id, encodeUpdateError(trackMismatch));
                    return;
                  }
                  h.dropSockets({ code: 1006 });
                }),
            );

            const { atoms } = yield* makeServerAtoms(state);
            const registry = yield* makeScopedRegistry();
            yield* awaitLiveConfig(registry, atoms, host.environmentId);

            const pendingFiber = yield* forkServerUpdateCommand(
              registry,
              atoms,
              host.environmentId,
              "0.0.31",
            );
            const awaitPending = Fiber.join(pendingFiber);

            const stateAtom = serverUpdateStateAtom(host.environmentId);

            if (!unary && loss !== "no_progress") {
              yield* Deferred.await(progressSent);
              yield* awaitAtomMatch(
                registry,
                stateAtom,
                (current) => current.status === "running" && current.stage === "installing",
              );
            }

            if (loss === "cancel") {
              yield* Fiber.interrupt(pendingFiber);
              const cancelledExit = yield* Fiber.await(pendingFiber);
              yield* Deferred.await(cancelObserved);
              expect(Exit.isFailure(cancelledExit)).toBe(true);
              if (Exit.isFailure(cancelledExit)) {
                expect(Cause.hasInterruptsOnly(cancelledExit.cause)).toBe(true);
              }
              expect(registry.get(stateAtom)).toEqual({ status: "idle" });
              expect(yield* Deferred.isDone(observing)).toBe(false);
              return;
            }

            yield* Deferred.succeed(releasePostProgress, undefined);

            if (loss === "socket") {
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              if (resumes) {
                yield* TestClock.adjust("2 seconds");
                yield* state.awaitState(
                  host.environmentId,
                  (s) => s.phase === "connected" && s.generation >= 2,
                );
              }
            }

            const first = yield* Effect.raceFirst(
              awaitPending.pipe(Effect.as("settled" as const)),
              Deferred.await(observing).pipe(Effect.as("observing" as const)),
            );

            if (!resumes) {
              expect(first).toBe("settled");
              expect(yield* Deferred.isDone(observing)).toBe(false);
              const failure = yield* awaitPending;
              expect(AsyncResult.isFailure(failure)).toBe(true);
              const failed = registry.get(stateAtom);
              if (
                loss === "socket" &&
                AsyncResult.isFailure(failure) &&
                Cause.hasInterruptsOnly(failure.cause)
              ) {
                // Closing the socket tears down the real RpcSession, interrupting the in-flight
                // stream before SocketCloseError propagates; desktop-managed does not resume and
                // updateServer's onExit resets interrupt-only exits to idle.
                expect(failed).toEqual({ status: "idle" });
                return;
              }
              expect(failed).toMatchObject({ status: "failed" });
              if (
                loss === "track_mismatch" &&
                AsyncResult.isFailure(failure) &&
                failed.status === "failed"
              ) {
                const cause = Cause.squash(failure.cause);
                const marked = errorI18nMessage(cause);
                expect(marked).toHaveLength(2);
                expect(failed.i18nMessage).toEqual(marked);
                expect(errorDisplayMessage(cause)).toBe(trackMismatch.message);
                expect(serverUpdateFailureText(failed)).toBe(trackMismatch.message);
              }
              return;
            }

            expect(first).toBe("observing");
            expect(registry.get(stateAtom)).toMatchObject({
              status: "running",
              stage: "resuming",
            });
            yield* Queue.offer(readyEvents, makeReadyEvent(h.descriptor, "0.0.30"));
            yield* Deferred.await(oldReadyObserved);
            expect(registry.get(stateAtom)).toMatchObject({ status: "running" });

            yield* Queue.offer(readyEvents, makeReadyEvent(h.descriptor, "0.0.31"));
            const settled = yield* awaitPending;
            expect(AsyncResult.isSuccess(settled)).toBe(true);
            expect(registry.get(stateAtom)).toEqual({ status: "idle" });
          }),
        ),
      );
    });
  });

  describe("launcher update resume", () => {
    const committed = (
      id: string,
      fromVersion: string,
      targetVersion: string,
    ): ServerSelfUpdateOutcome => ({
      id,
      fromVersion,
      targetVersion,
      status: "committed",
    });

    it.effect("fails promptly when a server the launcher did not start comes back", () => {
      const host = Story.Host.define("env-launcher-uncommitted", {
        label: "Launcher Host",
        httpBaseUrl: "https://launcher.example.test",
        serverVersion: "0.0.30",
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          serverSelfUpdate: "boot-service",
          serverSelfUpdateProgress: true,
        },
      });
      const story = Story.make({
        name: "launcher-resume-uncommitted",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("accept update and return replacement without matching updateOutcome", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            const resumeSubscribed = yield* Deferred.make<void>();
            let acknowledged = false;

            h.setRpcHandler(WS_METHODS.serverUpdateServerWithProgress, ({ socket, request }) =>
              Effect.sync(() => {
                acknowledged = true;
                socket.sendChunk(request.id, [
                  encodeUpdateProgress({
                    type: "complete",
                    result: {
                      targetVersion: "0.0.31",
                      method: "boot-service",
                      updateId: "update-1",
                    },
                  }),
                ]);
                socket.sendExitSuccess(request.id, null);
              }),
            );

            h.setRpcHandler(
              WS_METHODS.subscribeServerLifecycle,
              ({ socket, request, interrupted }) =>
                Effect.gen(function* () {
                  if (!acknowledged) {
                    socket.sendChunk(request.id, [
                      encodeLifecycleEvent(
                        makeReadyEvent(h.descriptor, "0.0.30", "2026-08-01T00:00:00.000Z"),
                      ),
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
                          makeReadyEvent(h.descriptor, "0.0.30", "2026-08-01T00:00:00.000Z"),
                        ),
                      ]);
                      yield* Effect.sleep("1 minute");
                      socket.sendChunk(request.id, [
                        encodeLifecycleEvent(
                          makeReadyEvent(h.descriptor, "0.0.31", "2026-08-01T00:05:00.000Z"),
                        ),
                      ]);
                      return yield* Effect.never;
                    }),
                  );
                }),
            );

            const { atoms } = yield* makeServerAtoms(state);
            const registry = yield* makeScopedRegistry();
            yield* awaitLiveConfig(registry, atoms, host.environmentId);

            const updateStateAtom = serverUpdateStateAtom(host.environmentId);
            const pendingFiber = yield* forkServerUpdateCommand(
              registry,
              atoms,
              host.environmentId,
              "0.0.31",
            );

            yield* Deferred.await(resumeSubscribed);
            yield* TestClock.adjust("1 second");
            yield* Effect.yieldNow;
            expect(registry.get(updateStateAtom)).toMatchObject({
              status: "running",
              stage: "resuming",
            });

            yield* TestClock.adjust("1 minute");
            const result = yield* Fiber.join(pendingFiber);
            expect(AsyncResult.isFailure(result)).toBe(true);
            expect(registry.get(updateStateAtom)).toEqual(UNCOMMITTED_RESUME);
          }),
        ),
      );
    });

    it.effect(
      "waits for this update's outcome when a reconnect lands between the baseline and the request",
      () => {
        const host = Story.Host.define("env-launcher-reconnect-baseline", {
          label: "Launcher Reconnect Host",
          httpBaseUrl: "https://launcher-reconnect.example.test",
          serverVersion: "0.0.30",
          capabilities: {
            repositoryIdentity: true,
            connectionProbe: true,
            serverSelfUpdate: "boot-service",
            serverSelfUpdateProgress: true,
          },
        });
        const story = Story.make({
          name: "launcher-resume-reconnect-after-baseline",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do(
            "reconnect real supervisor between baseline lifecycle read and update request",
            (state) =>
              Effect.gen(function* () {
                const h = state.host(host);
                const baselineClosing = yield* Deferred.make<void>();
                const reconnectedGate = yield* Deferred.make<void>();
                const resumeSubscribed = yield* Deferred.make<void>();
                let acknowledged = false;
                let baselineTriggered = false;
                const updateRequestSockets: Array<number> = [];

                h.setRpcHandler(WS_METHODS.serverUpdateServerWithProgress, ({ socket, request }) =>
                  Effect.sync(() => {
                    acknowledged = true;
                    updateRequestSockets.push(h.sockets.indexOf(socket));
                    socket.sendChunk(request.id, [
                      encodeUpdateProgress({
                        type: "complete",
                        result: {
                          targetVersion: "0.0.31",
                          method: "boot-service",
                          updateId: "update-1",
                        },
                      }),
                    ]);
                    socket.sendExitSuccess(request.id, null);
                  }),
                );

                h.setRpcHandler(
                  WS_METHODS.subscribeServerLifecycle,
                  ({ socket, request, interrupted }) =>
                    Effect.gen(function* () {
                      if (!acknowledged) {
                        socket.sendChunk(request.id, [
                          encodeLifecycleEvent(
                            makeReadyEvent(h.descriptor, "0.0.30", "2026-08-01T00:00:00.000Z"),
                          ),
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
                              makeReadyEvent(h.descriptor, "0.0.30", "2026-08-01T00:01:00.000Z"),
                            ),
                          ]);
                          yield* Effect.sleep("1 minute");
                          socket.sendChunk(request.id, [
                            encodeLifecycleEvent(
                              makeReadyEvent(
                                h.descriptor,
                                "0.0.31",
                                "2026-08-01T00:05:00.000Z",
                                committed("update-1", "0.0.30", "0.0.31"),
                              ),
                            ),
                          ]);
                          return yield* Effect.never;
                        }),
                      );
                    }),
                );

                const observerLayer = Layer.succeed(EnvironmentRpcSubscriptionObserver, {
                  observe: Effect.fn("EnvironmentRpcSubscriptionObserver.observe")((subscription) =>
                    Effect.succeed(
                      subscription.method === WS_METHODS.subscribeServerLifecycle &&
                        !baselineTriggered
                        ? Effect.suspend(() => {
                            baselineTriggered = true;
                            return Deferred.succeed(baselineClosing, undefined).pipe(
                              Effect.andThen(Deferred.await(reconnectedGate)),
                            );
                          })
                        : Effect.void,
                    ),
                  ),
                });

                const { atoms } = yield* makeServerAtoms(state, undefined, observerLayer);
                const registry = yield* makeScopedRegistry();
                yield* awaitLiveConfig(registry, atoms, host.environmentId);

                const updateStateAtom = serverUpdateStateAtom(host.environmentId);
                const pendingFiber = yield* forkServerUpdateCommand(
                  registry,
                  atoms,
                  host.environmentId,
                  "0.0.31",
                );

                yield* Deferred.await(baselineClosing);
                h.dropSockets({ code: 1012 });
                yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff");
                yield* TestClock.adjust("2 seconds");
                yield* state.awaitState(
                  host.environmentId,
                  (s) => s.phase === "connected" && s.generation >= 2,
                );
                yield* Deferred.succeed(reconnectedGate, undefined);

                yield* Deferred.await(resumeSubscribed);
                expect(updateRequestSockets).toEqual([1]);

                yield* TestClock.adjust("1 second");
                yield* Effect.yieldNow;
                expect(registry.get(updateStateAtom)).toMatchObject({
                  status: "running",
                  stage: "resuming",
                });

                yield* TestClock.adjust("1 minute");
                const result = yield* Fiber.join(pendingFiber);
                expect(AsyncResult.isSuccess(result)).toBe(true);
                expect(registry.get(updateStateAtom)).toEqual({ status: "idle" });
              }),
          ),
        );
      },
    );
  });

  describe("server config projection, cache persistence, and machine catalogs", () => {
    it.effect("caches the lists a cwd snapshot loaded for a catalog digest", () => {
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const codexId = ProviderInstanceId.make("codex");
      const cursorId = ProviderInstanceId.make("cursor");
      const slashCommands = [{ name: "compact" }];

      const providersFor = (claudeDigest = "d1") => [
        makeProvider("claudeAgent", "claudeAgent", { catalogDigest: claudeDigest }),
        makeProvider("codex", "codex", { catalogDigest: "c1" }),
        makeProvider("cursor", "cursor", { catalogDigest: "t1" }),
      ];

      const host = Story.Host.define("env-catalog-digest", {
        label: "Catalog Host",
        httpBaseUrl: "https://catalog.example.test",
        serverConfig: {
          providers: providersFor("d1"),
        },
      });

      const story = Story.make({
        name: "provider-machine-catalog-digest-caching",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "fetch machine catalogs by digest, persist, survive reconnect, ignore stale, buffer newer",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              let nextRefreshProviders: ServerConfig["providers"] = [];

              h.setRpcHandler(WS_METHODS.serverRefreshProviders, ({ socket, request }) =>
                Effect.sync(() => {
                  decodeRefreshProvidersInput(request.payload);
                  socket.sendExitSuccess(
                    request.id,
                    encodeProviderUpdated({ providers: nextRefreshProviders }),
                  );
                }),
              );

              const { atoms } = yield* makeServerAtoms(state, {
                environmentThemes: true,
                usageLimitSources: true,
                providerCatalogDigests: true,
              });
              const registry = yield* makeScopedRegistry();
              const configAtom = atoms.configValueAtom(host.environmentId);
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              nextRefreshProviders = [
                makeProvider("claudeAgent", "claudeAgent", {
                  catalogDigest: "d1",
                  slashCommands,
                  skills: [],
                }),
              ];
              yield* atoms.refreshProviders.run(registry, {
                environmentId: host.environmentId,
                input: { instanceId: claudeId, cwd: "/repo" },
              });
              const loaded = yield* awaitAtomMatch(
                registry,
                configAtom,
                (cfg) => cfg?.providers[0]?.loadedCatalogDigest === "d1",
              );
              expect(loaded?.providers[0]?.slashCommands).toEqual(slashCommands);

              yield* TestClock.adjust("10 seconds");
              yield* Effect.yieldNow;
              expect(
                state.storage.serverConfigCache.get(host.environmentId)?.providers[0],
              ).toMatchObject({
                slashCommands,
                loadedCatalogDigest: "d1",
              });

              h.dropSockets({ code: 1012 });
              yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff");
              yield* TestClock.adjust("2 seconds");
              yield* state.awaitState(
                host.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
              );
              const reconnectedSnapshot: ServerConfig = {
                ...h.serverConfig,
                keybindingsConfigPath: "/reconnected/keybindings.json",
                providers: providersFor("d1"),
              };
              h.serverConfig = reconnectedSnapshot;
              h.pushServerConfig({ version: 1, type: "snapshot", config: reconnectedSnapshot });
              const reconnected = yield* awaitAtomMatch(
                registry,
                configAtom,
                (cfg) => cfg?.keybindingsConfigPath === "/reconnected/keybindings.json",
              );
              expect(reconnected?.providers[0]).toMatchObject({
                slashCommands,
                loadedCatalogDigest: "d1",
              });

              nextRefreshProviders = [
                makeProvider("claudeAgent", "claudeAgent", {
                  catalogDigest: "d0",
                  slashCommands: [{ name: "old" }],
                  skills: [],
                }),
              ];
              yield* atoms.refreshProviders.run(registry, {
                environmentId: host.environmentId,
                input: { instanceId: claudeId, cwd: "/repo" },
              });
              nextRefreshProviders = [
                makeProvider("codex", "codex", {
                  catalogDigest: "c1",
                  slashCommands: [],
                  skills: [],
                }),
              ];
              yield* atoms.refreshProviders.run(registry, {
                environmentId: host.environmentId,
                input: { instanceId: codexId, cwd: "/repo" },
              });
              const afterOld = yield* awaitAtomMatch(
                registry,
                configAtom,
                (cfg) => cfg?.providers[1]?.loadedCatalogDigest === "c1",
              );
              expect(afterOld?.providers[0]).toMatchObject({
                slashCommands,
                loadedCatalogDigest: "d1",
              });

              const newerCommands = [{ name: "new" }];
              nextRefreshProviders = [
                makeProvider("claudeAgent", "claudeAgent", {
                  catalogDigest: "d2",
                  slashCommands: newerCommands,
                  skills: [],
                }),
              ];
              yield* atoms.refreshProviders.run(registry, {
                environmentId: host.environmentId,
                input: { instanceId: claudeId, cwd: "/repo" },
              });
              nextRefreshProviders = [
                makeProvider("cursor", "cursor", {
                  catalogDigest: "t1",
                  slashCommands: [],
                  skills: [],
                }),
              ];
              yield* atoms.refreshProviders.run(registry, {
                environmentId: host.environmentId,
                input: { instanceId: cursorId, cwd: "/repo" },
              });
              const kept = yield* awaitAtomMatch(
                registry,
                configAtom,
                (cfg) => cfg?.providers[2]?.loadedCatalogDigest === "t1",
              );
              expect(kept?.providers[0]).toMatchObject({ loadedCatalogDigest: "d1" });

              const advancedConfig: ServerConfig = {
                ...h.serverConfig,
                providers: providersFor("d2"),
              };
              h.serverConfig = advancedConfig;
              h.pushServerConfig({ version: 1, type: "snapshot", config: advancedConfig });
              const advanced = yield* awaitAtomMatch(
                registry,
                configAtom,
                (cfg) => cfg?.providers[0]?.loadedCatalogDigest === "d2",
              );
              expect(advanced?.providers[0]).toMatchObject({
                slashCommands: newerCommands,
                loadedCatalogDigest: "d2",
              });
            }),
        ),
      );
    });

    it.effect.each([true, false])(
      "starts from cached configuration and writes only a changed live projection (changed: %s)",
      (changed) =>
        Effect.gen(function* () {
          const releaseLive = yield* Deferred.make<void>();
          const host = Story.Host.define(`env-config-cache-${changed ? "dirty" : "clean"}`, {
            label: "Cache Host",
            httpBaseUrl: "https://cache.example.test",
            serverConfig: {
              keybindingsConfigPath: changed
                ? "/live/keybindings.json"
                : "/cached/keybindings.json",
            },
          });

          const story = Story.make({
            name: `config-cache-first-${changed ? "changed" : "unchanged"}`,
            hosts: [host],
          });

          yield* story(
            Story.do("seed serverConfigCache and defer live config snapshot", (state) => {
              const h = state.host(host);
              const cachedConfig = makeDefaultServerConfig(h.descriptor, {
                keybindingsConfigPath: "/cached/keybindings.json",
              });
              state.storage.serverConfigCache.set(host.environmentId, cachedConfig);
              h.setDeferInitialConfig(releaseLive);
            }),
            Story.Client.registerBearer(host),
            Story.do(
              "mount projection before live snapshot arrives, then release live snapshot and verify dirty-only save",
              (state) =>
                Effect.gen(function* () {
                  const { atoms } = yield* makeServerAtoms(state);
                  const registry = yield* makeScopedRegistry();
                  const projectionAtom = atoms.configProjection({
                    environmentId: host.environmentId,
                    input: {},
                  });
                  yield* AtomRegistry.mount(registry, projectionAtom);

                  const cached = yield* awaitAtomMatch(
                    registry,
                    projectionAtom,
                    (result) => AsyncResult.isSuccess(result) && result.value.source === "cache",
                  );
                  expect(AsyncResult.getOrThrow(cached).config.keybindingsConfigPath).toBe(
                    "/cached/keybindings.json",
                  );
                  expect(state.storage.counters.serverConfigSaves).toBe(0);

                  yield* Deferred.succeed(releaseLive, undefined);
                  yield* state.awaitState(host.environmentId, (s) => s.phase === "connected");

                  const live = yield* awaitAtomMatch(
                    registry,
                    projectionAtom,
                    (result) => AsyncResult.isSuccess(result) && result.value.source === "live",
                  );
                  const expectedPath = changed
                    ? "/live/keybindings.json"
                    : "/cached/keybindings.json";
                  expect(AsyncResult.getOrThrow(live).config.keybindingsConfigPath).toBe(
                    expectedPath,
                  );

                  yield* TestClock.adjust("10 seconds");
                  yield* Effect.yieldNow;
                  if (changed) {
                    expect(state.storage.counters.serverConfigSaves).toBe(1);
                    expect(
                      state.storage.serverConfigCache.get(host.environmentId)
                        ?.keybindingsConfigPath,
                    ).toBe("/live/keybindings.json");
                  } else {
                    expect(state.storage.counters.serverConfigSaves).toBe(0);
                  }
                }),
            ),
          );
        }),
    );
  });

  describe("shared server lifecycle stream and welcome reset", () => {
    it.effect(
      "opens one subscribeServerLifecycle stream per environment, avoids spurious welcome notifications, and resets welcome on reconnect",
      () => {
        const host = Story.Host.define("env-lifecycle-shared", {
          label: "Lifecycle Host",
          httpBaseUrl: "https://lifecycle.example.test",
        });

        const story = Story.make({
          name: "shared-lifecycle-stream-and-welcome-reset",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("mount welcome, updateOutcome, and legacyThreadMigration together", (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              let subscribeCalls = 0;
              const firstEvents = yield* Queue.unbounded<ServerLifecycleStreamEventType>();
              const secondEvents = yield* Queue.unbounded<ServerLifecycleStreamEventType>();
              const firstSubscribed = yield* Deferred.make<void>();
              const secondSubscribed = yield* Deferred.make<void>();

              h.setRpcHandler(
                WS_METHODS.subscribeServerLifecycle,
                ({ socket, request, interrupted }) =>
                  Effect.gen(function* () {
                    subscribeCalls += 1;
                    const callIndex = subscribeCalls;
                    const queue = callIndex === 1 ? firstEvents : secondEvents;
                    yield* Deferred.succeed(
                      callIndex === 1 ? firstSubscribed : secondSubscribed,
                      undefined,
                    );
                    yield* Effect.raceFirst(
                      Deferred.await(interrupted),
                      Effect.forever(
                        Queue.take(queue).pipe(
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

              const firstWelcome: ServerLifecycleWelcomePayload = {
                environment: h.descriptor,
                cwd: "/first",
                projectName: "first",
              };
              const secondWelcome: ServerLifecycleWelcomePayload = {
                environment: h.descriptor,
                cwd: "/second",
                projectName: "second",
              };
              const outcome: ServerSelfUpdateOutcome = {
                id: "update-1",
                fromVersion: "0.0.30",
                targetVersion: "0.0.31",
                status: "rolled-back",
                reason: "prepared-timeout",
              };
              const migration: ServerLifecycleLegacyThreadMigrationPayload = {
                status: "running",
                totalThreadCount: 4,
              };

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* makeScopedRegistry();
              const target = { environmentId: host.environmentId, input: {} };
              const welcomeAtom = atoms.welcome(target);
              const outcomeAtom = atoms.updateOutcome(target);
              const migrationAtom = atoms.legacyThreadMigration(target);

              yield* AtomRegistry.mount(registry, welcomeAtom);
              yield* AtomRegistry.mount(registry, outcomeAtom);
              yield* AtomRegistry.mount(registry, migrationAtom);
              yield* Deferred.await(firstSubscribed);
              expect(subscribeCalls).toBe(1);

              let welcomeNotifications = 0;
              const unwatchWelcome = registry.subscribe(welcomeAtom, () => {
                welcomeNotifications += 1;
              });
              yield* Effect.addFinalizer(() => Effect.sync(unwatchWelcome));

              const welcomeReceived = yield* awaitAtomMatch(
                registry,
                welcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.cwd === firstWelcome.cwd,
              ).pipe(Effect.forkChild);
              const outcomeReceived = yield* awaitAtomMatch(
                registry,
                outcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.id === outcome.id,
              ).pipe(Effect.forkChild);
              const migrationReceived = yield* awaitAtomMatch(
                registry,
                migrationAtom,
                (result) =>
                  AsyncResult.isSuccess(result) &&
                  result.value.totalThreadCount === migration.totalThreadCount,
              ).pipe(Effect.forkChild);

              yield* Queue.offer(firstEvents, {
                version: 1,
                sequence: 1,
                type: "welcome",
                payload: firstWelcome,
              });
              expect(AsyncResult.getOrElse(yield* Fiber.join(welcomeReceived), () => null)).toEqual(
                firstWelcome,
              );
              const welcomeNotificationsAfterWelcome = welcomeNotifications;

              yield* Queue.offer(firstEvents, {
                version: 1,
                sequence: 2,
                type: "ready",
                payload: {
                  at: "2026-08-01T00:00:00.000Z",
                  environment: h.descriptor,
                  updateOutcome: outcome,
                },
              });
              yield* Queue.offer(firstEvents, {
                version: 1,
                sequence: 3,
                type: "legacyThreadMigration",
                payload: migration,
              });

              expect(AsyncResult.getOrElse(yield* Fiber.join(outcomeReceived), () => null)).toEqual(
                outcome,
              );
              expect(
                AsyncResult.getOrElse(yield* Fiber.join(migrationReceived), () => null),
              ).toEqual(migration);
              expect(welcomeNotifications).toBe(welcomeNotificationsAfterWelcome);
              expect(subscribeCalls).toBe(1);

              // Real reconnect clears welcome back to Initial and opens one fresh lifecycle stream.
              const cleared = yield* awaitAtomMatch(
                registry,
                welcomeAtom,
                AsyncResult.isInitial,
              ).pipe(Effect.forkChild);
              h.dropSockets({ code: 1012 });
              yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff");
              yield* TestClock.adjust("2 seconds");
              yield* state.awaitState(
                host.environmentId,
                (s) => s.phase === "connected" && s.generation >= 2,
              );
              yield* Deferred.await(secondSubscribed);
              yield* Fiber.join(cleared);
              expect(subscribeCalls).toBe(2);

              const reconnectedWelcome = yield* awaitAtomMatch(
                registry,
                welcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.cwd === secondWelcome.cwd,
              ).pipe(Effect.forkChild);
              // Stale event offered to old stream queue is ignored; only new stream's welcome applies.
              yield* Queue.offer(firstEvents, {
                version: 1,
                sequence: 4,
                type: "welcome",
                payload: { ...firstWelcome, cwd: "/stale" },
              });
              yield* Queue.offer(secondEvents, {
                version: 1,
                sequence: 1,
                type: "welcome",
                payload: secondWelcome,
              });
              expect(
                AsyncResult.getOrElse(yield* Fiber.join(reconnectedWelcome), () => null),
              ).toEqual(secondWelcome);
            }),
          ),
        );
      },
    );
  });

  describe("live host resources polling", () => {
    it.effect("polls every 15s while mounted and stops immediately on unmount", () => {
      const host = Story.Host.define("env-host-resources", {
        label: "Resources Host",
        httpBaseUrl: "https://resources.example.test",
      });

      const story = Story.make({
        name: "live-host-resources-polling",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("poll liveHostResources on 15s setTimeout interval and stop on unmount", (state) =>
          Effect.gen(function* () {
            // `refreshEveryUntilFinal` in `src/state/runtime.ts` schedules polling with global `setTimeout`.
            yield* Effect.acquireRelease(
              Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
              () => Effect.sync(() => vi.useRealTimers()),
            );

            const h = state.host(host);
            let reads = 0;
            h.setRpcHandler(WS_METHODS.serverGetHostResources, ({ socket, request }) =>
              Effect.sync(() => {
                const sample = reads++;
                socket.sendExitSuccess(
                  request.id,
                  encodeHostResources({
                    sampledAt: sample,
                    cpuUtilization: 0.25,
                    cpuCount: 8,
                    availableMemoryBytes: 8_000,
                    totalMemoryBytes: 16_000,
                  }),
                );
              }),
            );

            const { atoms } = yield* makeServerAtoms(state);
            const registry = yield* makeScopedRegistry();
            const live = atoms.liveHostResources({
              environmentId: host.environmentId,
              input: {},
            });
            const unmount = registry.mount(live);
            const initial = yield* AtomRegistry.getResult(registry, live, {
              suspendOnWaiting: true,
            });
            expect(initial.sampledAt).toBe(0);
            expect(reads).toBe(1);

            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
            expect(reads).toBe(1);

            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(9_999));
            expect(reads).toBe(1);

            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
            const second = yield* awaitAtomMatch(
              registry,
              live,
              (result) =>
                AsyncResult.isSuccess(result) && !result.waiting && result.value.sampledAt === 1,
            );
            expect(AsyncResult.getOrThrow(second).sampledAt).toBe(1);
            expect(reads).toBe(2);

            unmount();
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
            expect(reads).toBe(2);
          }),
        ),
      );
    });
  });

  describe("MCP gateway, server icons, and toolsList selective query invalidation", () => {
    it.effect(
      "preserves mcpGatewayServers and mcpServerIcons triggers alongside the shared lifecycle stream",
      () => {
        const initialSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          defaultAutoPull: false,
          mcpGatewayEnabled: true,
          mcpServers: {
            linear: {
              enabled: true,
              transport: { type: "http", url: "https://mcp.linear.app/v1", headers: [] },
            },
          },
        };
        const host = Story.Host.define("env-mcp-triggers", {
          label: "MCP Host",
          httpBaseUrl: "https://mcp.example.test",
          serverConfig: { settings: initialSettings },
        });
        const story = Story.make({
          name: "mcp-gateway-and-icon-triggers",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("verify selective refresh triggers and shared lifecycle stream", (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              let lifecycleCalls = 0;
              let gatewayCalls = 0;
              let iconCalls = 0;

              h.setRpcHandler(WS_METHODS.subscribeServerLifecycle, ({ interrupted }) =>
                Effect.gen(function* () {
                  lifecycleCalls += 1;
                  yield* Deferred.await(interrupted);
                }),
              );
              h.setRpcHandler(WS_METHODS.mcpGatewayServers, ({ socket, request }) =>
                Effect.sync(() => {
                  gatewayCalls += 1;
                  socket.sendExitSuccess(
                    request.id,
                    encodeMcpGatewayServers({ enabled: true, servers: [] }),
                  );
                }),
              );
              h.setRpcHandler(WS_METHODS.mcpServerIcons, ({ socket, request }) =>
                Effect.sync(() => {
                  iconCalls += 1;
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

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* makeScopedRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              const gatewayAtom = atoms.mcpGatewayServers({
                environmentId: host.environmentId,
                input: {},
              });
              const iconsAtom = atoms.mcpServerIcons({
                environmentId: host.environmentId,
                input: {},
              });
              yield* AtomRegistry.mount(
                registry,
                atoms.welcome({ environmentId: host.environmentId, input: {} }),
              );
              yield* AtomRegistry.mount(
                registry,
                atoms.updateOutcome({ environmentId: host.environmentId, input: {} }),
              );
              yield* AtomRegistry.mount(
                registry,
                atoms.legacyThreadMigration({ environmentId: host.environmentId, input: {} }),
              );
              yield* AtomRegistry.mount(registry, gatewayAtom);
              yield* AtomRegistry.mount(registry, iconsAtom);

              yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
              yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
              expect(lifecycleCalls).toBe(1);
              expect(gatewayCalls).toBe(1);
              expect(iconCalls).toBe(1);

              const pushSettings = Effect.fn("McpStory.pushSettings")(function* (
                next: ServerSettings,
                predicate: (current: ServerSettings) => boolean,
              ) {
                h.serverConfig = { ...h.serverConfig, settings: next };
                h.pushServerConfig({
                  version: 1,
                  type: "settingsUpdated",
                  payload: { settings: next },
                });
                yield* awaitAtomMatch(
                  registry,
                  atoms.settingsValueAtom(host.environmentId),
                  (current) => current !== null && predicate(current),
                );
              });

              // Changing an MCP HTTP server URL refreshes both gateway servers and server icons.
              const v2Settings: ServerSettings = {
                ...initialSettings,
                mcpServers: {
                  linear: {
                    enabled: true,
                    transport: { type: "http", url: "https://mcp.linear.app/v2", headers: [] },
                  },
                },
              };
              yield* pushSettings(
                v2Settings,
                (current) =>
                  current.mcpServers.linear?.transport.type === "http" &&
                  current.mcpServers.linear.transport.url === "https://mcp.linear.app/v2",
              );
              yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
              yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
              expect(gatewayCalls).toBe(2);
              expect(iconCalls).toBe(2);

              // Unrelated settings changes leave mcpGatewayServers and mcpServerIcons untouched.
              yield* pushSettings(
                {
                  ...v2Settings,
                  defaultAutoPull: true,
                },
                (current) => current.defaultAutoPull === true,
              );
              yield* Effect.yieldNow;
              yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
              expect(gatewayCalls).toBe(2);
              expect(iconCalls).toBe(2);

              // Completing MCP sign-in bumps mcpGatewayRevision and refreshes both queries.
              yield* atoms.mcpGatewaySignInComplete.run(registry, {
                environmentId: host.environmentId,
                input: {
                  server: "linear",
                  callbackUrl: "http://127.0.0.1:4321/callback?code=ok",
                },
              });
              yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
              yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
              expect(gatewayCalls).toBe(3);
              expect(iconCalls).toBe(3);

              // Direct bumpMcpGatewayRevision also refreshes both queries.
              bumpMcpGatewayRevision(registry, host.environmentId);
              yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
              yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
              expect(gatewayCalls).toBe(4);
              expect(iconCalls).toBe(4);
              expect(lifecycleCalls).toBe(1);
            }),
          ),
        );
      },
    );

    it.effect(
      "keeps toolsList and mcpGatewayServers stable across unrelated config updates",
      () => {
        const baseProvider = makeProvider("codex", "codex", {
          checkedAt: "2026-01-01T00:00:00.000Z",
          skills: [],
          workspaceSnapshots: [
            {
              cwd: "/repo",
              checkedAt: "2026-01-01T00:00:00.000Z",
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const baseSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          defaultAutoPull: false,
          disabledSkills: [],
          mcpServers: {},
          projectSettingsOverrides: {},
          mcpGatewayEnabled: false,
          secretProviders: {},
        };
        const host = Story.Host.define("env-derived-query-triggers", {
          label: "Derived Triggers Host",
          httpBaseUrl: "https://derived.example.test",
          serverConfig: {
            providers: [baseProvider],
            settings: baseSettings,
          },
        });
        const story = Story.make({
          name: "tools-list-and-mcp-gateway-selective-invalidation",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do(
            "ignore unrelated churn, refetch selectively on skill/gateway toggles, and respect unmount/remount",
            (state) =>
              Effect.gen(function* () {
                const h = state.host(host);
                let toolsCalls = 0;
                let gatewayCalls = 0;

                h.setRpcHandler(WS_METHODS.toolsList, ({ socket, request }) =>
                  Effect.sync(() => {
                    toolsCalls += 1;
                    socket.sendExitSuccess(
                      request.id,
                      encodeToolsList({ mcpServers: [], skills: [] }),
                    );
                  }),
                );
                h.setRpcHandler(WS_METHODS.mcpGatewayServers, ({ socket, request }) =>
                  Effect.sync(() => {
                    gatewayCalls += 1;
                    socket.sendExitSuccess(
                      request.id,
                      encodeMcpGatewayServers({ enabled: false, servers: [] }),
                    );
                  }),
                );

                const { atoms } = yield* makeServerAtoms(state, { usageLimitSources: true });
                const registry = yield* makeScopedRegistry({
                  scheduleTask: (task) => {
                    let cancelled = false;
                    queueMicrotask(() => {
                      if (!cancelled) task();
                    });
                    return () => {
                      cancelled = true;
                    };
                  },
                });
                yield* awaitLiveConfig(registry, atoms, host.environmentId);

                const toolsAtom = atoms.toolsList({ environmentId: host.environmentId, input: {} });
                const gatewayAtom = atoms.mcpGatewayServers({
                  environmentId: host.environmentId,
                  input: {},
                });
                const unmountTools = registry.mount(toolsAtom);
                let unmountGateway = registry.mount(gatewayAtom);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    unmountTools();
                    unmountGateway();
                  }),
                );

                yield* AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true });
                yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
                expect(toolsCalls).toBe(1);
                expect(gatewayCalls).toBe(1);

                // Unrelated updates (usage limit polls, checkedAt, workspaceSnapshots.slashCommands, defaultAutoPull).
                const unrelatedConfig: ServerConfig = {
                  ...h.serverConfig,
                  usageLimitSources: [
                    {
                      id: UsageLimitSourceId.make("usage-1"),
                      kind: "http",
                      label: "Usage 1",
                      checkedAt: "2026-01-01T00:01:00.000Z",
                      accounts: [],
                    },
                  ],
                  providers: [
                    {
                      ...baseProvider,
                      checkedAt: "2026-01-01T00:01:00.000Z",
                      workspaceSnapshots: [
                        {
                          cwd: "/repo",
                          checkedAt: "2026-01-01T00:01:00.000Z",
                          slashCommands: [{ name: "compact" }],
                          skills: [],
                        },
                      ],
                    },
                  ],
                  settings: { ...baseSettings, defaultAutoPull: true },
                };
                h.serverConfig = unrelatedConfig;
                h.pushServerConfig({ version: 1, type: "snapshot", config: unrelatedConfig });
                yield* awaitAtomMatch(
                  registry,
                  atoms.configValueAtom(host.environmentId),
                  (cfg) => cfg?.settings.defaultAutoPull === true,
                );
                yield* Effect.yieldNow;
                expect(toolsCalls).toBe(1);
                expect(gatewayCalls).toBe(1);

                const pushSettings = Effect.fn("DerivedTriggers.pushSettings")(function* (
                  next: ServerSettings,
                ) {
                  h.serverConfig = { ...h.serverConfig, settings: next };
                  h.pushServerConfig({
                    version: 1,
                    type: "settingsUpdated",
                    payload: { settings: next },
                  });
                  yield* awaitAtomMatch(
                    registry,
                    atoms.settingsValueAtom(host.environmentId),
                    (current) => current !== null && sameServerSettings(current, next),
                  );
                });

                // A skill toggle refetches only toolsList.
                const skillToggled: ServerSettings = {
                  ...baseSettings,
                  defaultAutoPull: true,
                  disabledSkills: ["skill-a"],
                };
                yield* pushSettings(skillToggled);
                yield* AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true });
                expect(toolsCalls).toBe(2);
                expect(gatewayCalls).toBe(1);

                // Toggling the MCP gateway refetches only mcpGatewayServers.
                const gatewayEnabled: ServerSettings = {
                  ...skillToggled,
                  mcpGatewayEnabled: true,
                };
                yield* pushSettings(gatewayEnabled);
                yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
                expect(toolsCalls).toBe(2);
                expect(gatewayCalls).toBe(2);

                // Remounting while fresh after the projected trigger atom was disposed must not refetch.
                unmountGateway();
                yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
                unmountGateway = registry.mount(gatewayAtom);
                yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
                expect(gatewayCalls).toBe(2);

                // Changing a relevant field while unmounted stays silent until remount, then refetches once.
                unmountGateway();
                unmountGateway = () => {};
                yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
                yield* pushSettings({
                  ...skillToggled,
                  mcpGatewayEnabled: false,
                });
                yield* Effect.yieldNow;
                expect(gatewayCalls).toBe(2);

                unmountGateway = registry.mount(gatewayAtom);
                yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
                expect(gatewayCalls).toBe(3);
              }),
          ),
        );
      },
    );
  });

  describe("resource telemetry history incremental merge and fallback", () => {
    it.effect.each([
      ["resourceTelemetryHistory", WS_METHODS.serverGetResourceTelemetryHistory],
      ["processResourceHistory", WS_METHODS.serverGetProcessResourceHistory],
    ] as const)(
      "%s merges recomputed leading partial and trailing incremental buckets, and falls back to full reads when leading buckets are missing",
      ([atomKey, method]) => {
        const host = Story.Host.define(`env-telemetry-${atomKey}`, {
          label: "Telemetry Host",
          httpBaseUrl: "https://telemetry.example.test",
        });
        const story = Story.make({
          name: `incremental-${atomKey}`,
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do("verify initial read, incremental merge, and full-read fallback", (state) =>
            Effect.gen(function* () {
              // `refreshEveryUntilFinal` schedules 5s history polling with global `setTimeout`.
              yield* Effect.acquireRelease(
                Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
                () => Effect.sync(() => vi.useRealTimers()),
              );

              const h = state.host(host);
              const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
              const telemetryBucket = (
                startOffsetMs: number,
                endOffsetMs: number,
                avgCpuPercent: number,
              ) => ({
                startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
                endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
                avgCpuPercent,
                maxCpuPercent: avgCpuPercent,
                maxRssBytes: 1_024,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                maxProcessCount: 1,
              });
              const processBucket = (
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

              const requests: Array<{
                readonly windowMs: number;
                readonly bucketMs: number;
                readonly sinceTimestamp?: number | undefined;
              }> = [];

              const encodeReply = (
                readAtOffsetMs: number,
                retainedSampleCount: number,
                bucketSpecs: ReadonlyArray<readonly [number, number, number]>,
                incremental?: boolean,
              ) =>
                atomKey === "resourceTelemetryHistory"
                  ? encodeTelemetryHistory({
                      readAt: DateTime.makeUnsafe(baseMs + readAtOffsetMs),
                      windowMs: 60_000,
                      bucketMs: 10_000,
                      sampleIntervalMs: 1_000,
                      retainedSampleCount,
                      buckets: bucketSpecs.map(([s, e, cpu]) => telemetryBucket(s, e, cpu)),
                      topProcesses: [],
                      health: TELEMETRY_HEALTH,
                      ...(incremental === undefined ? {} : { incremental }),
                    })
                  : encodeProcessHistory({
                      readAt: DateTime.makeUnsafe(baseMs + readAtOffsetMs),
                      windowMs: 60_000,
                      bucketMs: 10_000,
                      sampleIntervalMs: 1_000,
                      retainedSampleCount,
                      totalCpuSecondsApprox: 1,
                      buckets: bucketSpecs.map(([s, e, cpu]) => processBucket(s, e, cpu)),
                      topProcesses: [],
                      error: Option.none(),
                      ...(incremental === undefined ? {} : { incremental }),
                    });

              h.setRpcHandler(method, ({ socket, request }) =>
                Effect.sync(() => {
                  const decoded =
                    atomKey === "resourceTelemetryHistory"
                      ? decodeTelemetryHistoryInput(request.payload)
                      : decodeProcessHistoryInput(request.payload);
                  requests.push(decoded);
                  if (requests.length === 1) {
                    socket.sendExitSuccess(
                      request.id,
                      encodeReply(63_000, 7, [
                        [3_000, 10_000, 99],
                        [10_000, 20_000, 10],
                        [20_000, 30_000, 20],
                        [30_000, 40_000, 30],
                        [40_000, 50_000, 40],
                        [50_000, 60_000, 50],
                        [60_000, 63_000, 60],
                      ]),
                    );
                    return;
                  }
                  if (requests.length === 2) {
                    socket.sendExitSuccess(
                      request.id,
                      encodeReply(
                        68_000,
                        8,
                        [
                          [8_000, 10_000, 12],
                          [60_000, 68_000, 65],
                        ],
                        true,
                      ),
                    );
                    return;
                  }
                  if (requests.length === 3) {
                    socket.sendExitSuccess(
                      request.id,
                      encodeReply(
                        73_000,
                        8,
                        [
                          [60_000, 70_000, 66],
                          [70_000, 73_000, 70],
                        ],
                        true,
                      ),
                    );
                    return;
                  }
                  socket.sendExitSuccess(
                    request.id,
                    encodeReply(73_000, 8, [
                      [13_000, 20_000, 15],
                      [20_000, 30_000, 20],
                      [30_000, 40_000, 30],
                      [40_000, 50_000, 40],
                      [50_000, 60_000, 50],
                      [60_000, 70_000, 66],
                      [70_000, 73_000, 70],
                    ]),
                  );
                }),
              );

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* makeScopedRegistry();
              const history: Atom.Atom<
                AsyncResult.AsyncResult<
                  {
                    readonly buckets: ReadonlyArray<{
                      readonly startedAt: DateTime.Utc;
                      readonly endedAt: DateTime.Utc;
                      readonly avgCpuPercent: number;
                    }>;
                    readonly incremental?: boolean | undefined;
                  },
                  Error
                >
              > = atoms[atomKey]({
                environmentId: host.environmentId,
                input: { windowMs: 60_000, bucketMs: 10_000 },
              });
              const unmount = registry.mount(history);
              const first = yield* AtomRegistry.getResult(registry, history, {
                suspendOnWaiting: true,
              });
              expect(requests[0]).toEqual({ windowMs: 60_000, bucketMs: 10_000 });
              expect(first.buckets.map((entry) => entry.avgCpuPercent)).toEqual([
                99, 10, 20, 30, 40, 50, 60,
              ]);

              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
              const merged = AsyncResult.getOrThrow(
                yield* awaitAtomMatch(
                  registry,
                  history,
                  (result) =>
                    AsyncResult.isSuccess(result) &&
                    !result.waiting &&
                    result.value.buckets[0]?.avgCpuPercent === 12,
                ),
              );
              expect(requests[1]).toEqual({
                windowMs: 60_000,
                bucketMs: 10_000,
                sinceTimestamp: baseMs + 60_000,
              });
              expect(merged.incremental).toBe(false);
              expect(merged.buckets.map((entry) => entry.avgCpuPercent)).toEqual([
                12, 10, 20, 30, 40, 50, 65,
              ]);
              expect(DateTime.toEpochMillis(merged.buckets[0]!.startedAt)).toBe(baseMs + 8_000);

              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
              const fallback = AsyncResult.getOrThrow(
                yield* awaitAtomMatch(
                  registry,
                  history,
                  (result) =>
                    AsyncResult.isSuccess(result) &&
                    !result.waiting &&
                    result.value.buckets[0]?.avgCpuPercent === 15,
                ),
              );
              expect(requests[2]).toEqual({
                windowMs: 60_000,
                bucketMs: 10_000,
                sinceTimestamp: baseMs + 60_000,
              });
              expect(requests[3]).toEqual({
                windowMs: 60_000,
                bucketMs: 10_000,
              });
              expect(fallback.buckets.map((entry) => entry.avgCpuPercent)).toEqual([
                15, 20, 30, 40, 50, 66, 70,
              ]);
              expect(DateTime.toEpochMillis(fallback.buckets[0]!.startedAt)).toBe(baseMs + 13_000);
              unmount();
            }),
          ),
        );
      },
    );
  });

  describe("usage summary revision deduplication, interruption, failure fallback, and persistence", () => {
    it.effect(
      "passes ifRevision across provisional, plain, awaitRefresh, warm, and forced reads and hydrates cached buckets",
      () => {
        const host = Story.Host.define("env-usage-revision", {
          label: "Usage Revision Host",
          httpBaseUrl: "https://usage-rev.example.test",
        });
        const story = Story.make({
          name: "usage-summary-if-revision-dedup",
          hosts: [host],
        });

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do(
            "exercise ifRevision and notModified hydration across all read stages",
            (state) =>
              Effect.gen(function* () {
                const h = state.host(host);
                const requests: Array<UsageSummaryInput> = [];
                const bucket = {
                  day: UsageDay.make("2026-08-01"),
                  provider: "claude" as const,
                  model: "claude-fable-5",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 5,
                    reasoningTokens: 0,
                  },
                  costUsd: 0.01,
                  cacheSavingsUsd: 0,
                  costSource: "modelPriced" as const,
                  records: 1,
                  unpricedRecords: 0,
                  sessions: 1,
                };
                const baseSource: UsageSource = {
                  fingerprint: {
                    hostId: "host-1",
                    provider: "claude",
                    resolvedHomePath: "/home/user/.claude",
                    volumeId: "1:1",
                  },
                  status: "ok",
                  scannedFiles: 1,
                  skippedFiles: 0,
                  malformedRecords: 0,
                  distinctSessions: 1,
                  message: null,
                };
                const baseSummary: UsageSummary = {
                  contractVersion: USAGE_CONTRACT_VERSION,
                  readAt: "2026-08-01T10:00:00.000Z",
                  timeZone: "UTC",
                  sinceDay: UsageDay.make("2026-08-01"),
                  untilDay: UsageDay.make("2026-08-01"),
                  buckets: [bucket],
                  sources: [{ ...baseSource, refreshing: true }],
                  pricing: {
                    status: "fresh",
                    source: "litellm",
                    fetchedAt: "2026-08-01T09:00:00.000Z",
                    knownModels: 1,
                  },
                  scanDurationMs: 12,
                  revision: "rev-1",
                };

                h.setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
                  Effect.sync(() => {
                    socket.sendExitSuccess(request.id, encodeUsagePricing(baseSummary.pricing));
                  }),
                );
                h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                  Effect.sync(() => {
                    const input = decodeUsageSummaryInput(request.payload);
                    requests.push(input);
                    let reply: UsageSummary;
                    if (input.provisional === true) {
                      reply = baseSummary;
                    } else if (input.awaitRefresh === true) {
                      reply = {
                        ...baseSummary,
                        readAt: "2026-08-01T10:00:02.000Z",
                        buckets: [],
                        sources: [baseSource],
                        notModified: true,
                      };
                    } else if (requests.length === 2) {
                      reply = {
                        ...baseSummary,
                        readAt: "2026-08-01T10:00:01.000Z",
                        buckets: [],
                        notModified: true,
                      };
                    } else if (requests.length === 4) {
                      reply = {
                        ...baseSummary,
                        readAt: "2026-08-01T10:05:00.000Z",
                        buckets: [{ ...bucket, records: 2 }],
                        sources: [baseSource],
                        revision: "rev-2",
                      };
                    } else {
                      reply = {
                        ...baseSummary,
                        readAt: "2026-08-01T10:06:00.000Z",
                        buckets: [],
                        sources: [baseSource],
                        revision: "rev-2",
                        notModified: true,
                      };
                    }
                    socket.sendExitSuccess(request.id, encodeUsageSummary(reply));
                  }),
                );

                const { atoms } = yield* makeServerAtoms(state);
                const registry = yield* makeScopedRegistry();
                yield* awaitLiveConfig(registry, atoms, host.environmentId);

                const queryInput: UsageSummaryInput = {
                  timeZone: "UTC",
                  sinceDay: UsageDay.make("2026-08-01"),
                  untilDay: UsageDay.make("2026-08-01"),
                };
                const query = atoms.usageSummary({
                  environmentId: host.environmentId,
                  input: queryInput,
                });
                const unmount = registry.mount(query);
                const settled = yield* settledSummary(registry, query);
                expect(requests).toEqual([
                  { ...queryInput, provisional: true },
                  { ...queryInput, maxStaleMs: 60_000, ifRevision: "rev-1" },
                  { ...queryInput, awaitRefresh: true, maxStaleMs: 60_000, ifRevision: "rev-1" },
                ]);
                expect(settled.revision).toBe("rev-1");
                expect(settled.notModified).toBeUndefined();
                expect(settled.buckets).toEqual([bucket]);
                expect(settled.sources[0]?.refreshing).toBeUndefined();

                registry.refresh(query);
                const refreshed = AsyncResult.getOrThrow(
                  yield* awaitAtomMatch(
                    registry,
                    query,
                    (result) =>
                      AsyncResult.isSuccess(result) && !result.waiting && requests.length >= 4,
                  ),
                );
                expect(requests[3]).toEqual({
                  ...queryInput,
                  maxStaleMs: 60_000,
                  ifRevision: "rev-1",
                });
                expect(refreshed.revision).toBe("rev-2");
                expect(refreshed.buckets).toEqual([{ ...bucket, records: 2 }]);

                yield* atoms.refreshUsageRates.run(registry, {
                  environmentId: host.environmentId,
                  input: {},
                });
                registry.refresh(query);
                const forced = AsyncResult.getOrThrow(
                  yield* awaitAtomMatch(
                    registry,
                    query,
                    (result) =>
                      AsyncResult.isSuccess(result) && !result.waiting && requests.length >= 5,
                  ),
                );
                expect(requests[4]).toEqual({
                  ...queryInput,
                  ifRevision: "rev-2",
                });
                expect(forced.revision).toBe("rev-2");
                expect(forced.notModified).toBeUndefined();
                expect(forced.buckets).toEqual([{ ...bucket, records: 2 }]);
                unmount();
              }),
          ),
        );
      },
    );

    it.effect("restarts a pending usage read after a price change", () => {
      const host = Story.Host.define("env-usage-interrupt", {
        label: "Usage Interrupt Host",
        httpBaseUrl: "https://usage-interrupt.example.test",
      });
      const story = Story.make({
        name: "usage-summary-interrupt-on-price-change",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "interrupt pending usage RPC over the wire when usagePriceOverrides changes",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const started = yield* Deferred.make<void>();
              const interruptedObserved = yield* Deferred.make<void>();
              let requests = 0;

              h.setRpcHandler(
                WS_METHODS.serverGetUsageSummary,
                ({ socket, request, interrupted }) =>
                  Effect.gen(function* () {
                    requests += 1;
                    const reqNumber = requests;
                    const input = decodeUsageSummaryInput(request.payload);
                    if (reqNumber === 1) {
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

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* makeScopedRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              const summary = atoms.usageSummary({
                environmentId: host.environmentId,
                input: USAGE_INPUT,
              });
              const unmount = registry.mount(summary);
              yield* Deferred.await(started);

              const nextSettings: ServerSettings = {
                ...DEFAULT_SERVER_SETTINGS,
                usagePriceOverrides: {
                  "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
                },
              };
              h.serverConfig = { ...h.serverConfig, settings: nextSettings };
              h.pushServerConfig({
                version: 1,
                type: "settingsUpdated",
                payload: { settings: nextSettings },
              });
              yield* awaitAtomMatch(
                registry,
                atoms.settingsValueAtom(host.environmentId),
                (current) => current !== null && sameServerSettings(current, nextSettings),
              );

              yield* waitForUsageCost(registry, summary, 5);
              yield* Deferred.await(interruptedObserved);
              expect(requests).toBe(2);
              unmount();
            }),
        ),
      );
    });

    it.effect("keeps the cached usage summary when the awaited refresh fails", () => {
      const host = Story.Host.define("env-usage-refresh-fail", {
        label: "Usage Refresh Fail Host",
        httpBaseUrl: "https://usage-fail.example.test",
      });
      const story = Story.make({
        name: "usage-summary-preserve-on-failed-await-refresh",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "fail awaitRefresh with UsageReadError, keep cached summary, and skip provisional on price refresh",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const inputs: Array<UsageSummaryInput> = [];

              h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                Effect.sync(() => {
                  const input = decodeUsageSummaryInput(request.payload);
                  inputs.push(input);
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
                      makeUsageSummary(input, price, [
                        {
                          ...cursorSource(true),
                          ...(input.provisional === true ? { scannedFiles: 0 } : {}),
                        },
                      ]),
                    ),
                  );
                }),
              );

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* makeScopedRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              const summary = atoms.usageSummary({
                environmentId: host.environmentId,
                input: USAGE_INPUT,
              });
              const unmount = registry.mount(summary);

              expect((yield* settledSummary(registry, summary)).sources).toEqual([
                cursorSource(true),
              ]);
              expect(AsyncResult.isSuccess(registry.get(summary))).toBe(true);
              expect(
                inputs.map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
              ).toEqual([
                { provisional: true, awaitRefresh: undefined },
                { provisional: undefined, awaitRefresh: undefined },
                { provisional: undefined, awaitRefresh: true },
              ]);

              const nextSettings: ServerSettings = {
                ...DEFAULT_SERVER_SETTINGS,
                usagePriceOverrides: {
                  "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
                },
              };
              h.serverConfig = { ...h.serverConfig, settings: nextSettings };
              h.pushServerConfig({
                version: 1,
                type: "settingsUpdated",
                payload: { settings: nextSettings },
              });
              yield* awaitAtomMatch(
                registry,
                atoms.settingsValueAtom(host.environmentId),
                (current) => current !== null && sameServerSettings(current, nextSettings),
              );

              yield* waitForUsageCost(registry, summary, 5);
              expect(inputs[3]?.provisional).toBeUndefined();
              unmount();
            }),
        ),
      );
    });

    it.effect(
      "persists settled daily usage summaries across restart, skips provisional RPC when cached, skips hourly persistence, and clears maxStaleMs on forced refresh",
      () => {
        const host = Story.Host.define("env-usage-persistence", {
          label: "Usage Persistence Host",
          httpBaseUrl: "https://usage-persist.example.test",
        });
        const story = Story.make({
          name: "usage-summary-persistence-restart-and-forced-refresh",
          hosts: [host],
        });

        const secondClientInputs: Array<UsageSummaryInput> = [];

        return story(
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do(
            "session 1: settle daily usage summary and persist to EnvironmentQueryStore",
            (state) =>
              Effect.gen(function* () {
                const h = state.host(host);
                h.setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
                  Effect.sync(() => {
                    socket.sendExitSuccess(request.id, encodeUsagePricing(TEST_PRICING));
                  }),
                );
                h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                  Effect.sync(() => {
                    const input = decodeUsageSummaryInput(request.payload);
                    socket.sendExitSuccess(
                      request.id,
                      encodeUsageSummary(makeUsageSummary(input, 0)),
                    );
                  }),
                );

                const { atoms } = yield* makeServerAtoms(state);
                const registry = yield* makeScopedRegistry();
                yield* awaitLiveConfig(registry, atoms, host.environmentId);

                const firstSummary = atoms.usageSummary({
                  environmentId: host.environmentId,
                  input: USAGE_INPUT,
                });
                const unmountFirst = registry.mount(firstSummary);
                yield* settledSummary(registry, firstSummary);
                yield* Effect.yieldNow;
                expect(state.storage.queryCache.size).toBe(1);
                unmountFirst();
              }),
          ),
          Story.Client.restart(),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
          Story.do(
            "session 2: hydrate persisted daily summary, skip provisional, verify hourly opt-out and forced refresh",
            (state) =>
              Effect.gen(function* () {
                const h = state.host(host);
                const liveStarted = yield* Deferred.make<void>();
                const releaseLive = yield* Deferred.make<void>();
                let gateNextLive = true;
                let includeRefreshingSource = false;

                h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                  Effect.gen(function* () {
                    const input = decodeUsageSummaryInput(request.payload);
                    secondClientInputs.push(input);
                    if (gateNextLive) {
                      gateNextLive = false;
                      yield* Deferred.succeed(liveStarted, undefined);
                      yield* Deferred.await(releaseLive);
                    }
                    const sources = includeRefreshingSource
                      ? [
                          {
                            ...cursorSource(input.awaitRefresh !== true),
                            ...(input.provisional === true ? { scannedFiles: 0 } : {}),
                          },
                        ]
                      : [];
                    socket.sendExitSuccess(
                      request.id,
                      encodeUsageSummary(makeUsageSummary(input, 0, sources)),
                    );
                  }),
                );

                const { atoms } = yield* makeServerAtoms(state);
                const registry = yield* makeScopedRegistry();
                yield* awaitLiveConfig(registry, atoms, host.environmentId);

                const secondSummary = atoms.usageSummary({
                  environmentId: host.environmentId,
                  input: USAGE_INPUT,
                });
                const unmountSecond = registry.mount(secondSummary);
                const cached = yield* AtomRegistry.toStream(registry, secondSummary).pipe(
                  Stream.filterMap((result) =>
                    AsyncResult.isSuccess(result) ? Result.succeed(result.value) : Result.failVoid,
                  ),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                );
                expect(cached.sinceDay).toBe(USAGE_INPUT.sinceDay);

                yield* Deferred.await(liveStarted);
                expect(
                  secondClientInputs.map(({ provisional, maxStaleMs }) => ({
                    provisional,
                    maxStaleMs,
                  })),
                ).toEqual([{ provisional: undefined, maxStaleMs: 60_000 }]);

                yield* Deferred.succeed(releaseLive, undefined);
                yield* settledSummary(registry, secondSummary);

                // Explicit refresh via refreshUsageRates forces the next read to omit maxStaleMs.
                yield* atoms.refreshUsageRates.run(registry, {
                  environmentId: host.environmentId,
                  input: {},
                });
                registry.refresh(secondSummary);
                yield* awaitAtomMatch(
                  registry,
                  secondSummary,
                  (result) =>
                    AsyncResult.isSuccess(result) &&
                    !result.waiting &&
                    secondClientInputs.length >= 2,
                );
                expect(secondClientInputs[1]?.maxStaleMs).toBeUndefined();
                unmountSecond();

                // Hourly windows are not persisted to EnvironmentQueryStore.
                const savedBeforeHourly = state.storage.queryCache.size;
                const hourlySummary = atoms.usageSummary({
                  environmentId: host.environmentId,
                  input: {
                    ...USAGE_INPUT,
                    resolution: "hour",
                    sinceTime: "2026-09-03T12:00:00.000Z",
                    untilTime: "2026-09-04T12:00:00.000Z",
                  },
                });
                const unmountHourly = registry.mount(hourlySummary);
                yield* settledSummary(registry, hourlySummary);
                yield* Effect.yieldNow;
                expect(state.storage.queryCache.size).toBe(savedBeforeHourly);
                unmountHourly();

                // Forced refresh disables maxStaleMs on both the initial read and awaitRefresh follow-up.
                includeRefreshingSource = true;
                const forcedSummary = atoms.usageSummary({
                  environmentId: host.environmentId,
                  input: { ...USAGE_INPUT, maxStaleMs: 30_000 },
                });
                const unmountForced = registry.mount(forcedSummary);
                yield* settledSummary(registry, forcedSummary);
                const countBeforeForced = secondClientInputs.length;

                yield* atoms.refreshUsageRates.run(registry, {
                  environmentId: host.environmentId,
                  input: {},
                });
                registry.refresh(forcedSummary);
                yield* awaitAtomMatch(
                  registry,
                  forcedSummary,
                  (result) =>
                    AsyncResult.isSuccess(result) &&
                    !result.waiting &&
                    secondClientInputs.length >= countBeforeForced + 2,
                );
                const forcedCalls = secondClientInputs.slice(countBeforeForced);
                expect(
                  forcedCalls.map(({ awaitRefresh, maxStaleMs }) => ({
                    awaitRefresh,
                    maxStaleMs,
                  })),
                ).toEqual([
                  { awaitRefresh: undefined, maxStaleMs: undefined },
                  { awaitRefresh: true, maxStaleMs: undefined },
                ]);
                unmountForced();
              }),
          ),
        );
      },
    );
  });
});
