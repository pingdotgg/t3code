import {
  AgentToolsList,
  DEFAULT_SERVER_SETTINGS,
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
  UsageLimitSourceId,
  WS_METHODS,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleStreamEvent as ServerLifecycleStreamEventType,
  type ServerLifecycleStreamReadyEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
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
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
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
import type { FakeHost } from "../testkit/FakeHost.ts";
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

const decodeTelemetryHistoryInput = Schema.decodeUnknownSync(ResourceTelemetryHistoryInput);
const decodeProcessHistoryInput = Schema.decodeUnknownSync(ServerProcessResourceHistoryInput);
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

const makeServerAtoms = Effect.fn("ServerLifecycleStory.makeServerAtoms")(function* (
  state: Story.ClientStoryState,
  options?: Omit<Parameters<typeof createServerEnvironmentAtoms>[1], "initialConfigValueAtom">,
  extraLayer?: Layer.Layer<never>,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const atomRuntime = Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
      ...(extraLayer === undefined ? [] : [extraLayer]),
    ),
  );
  const sessions = createEnvironmentSessionAtoms(atomRuntime);
  const atoms = createServerEnvironmentAtoms(atomRuntime, {
    ...options,
    initialConfigValueAtom: sessions.initialConfigValueAtom,
  });
  return { atoms };
});

const awaitLiveConfig = Effect.fn("ServerLifecycleStory.awaitLiveConfig")(function* (
  registry: AtomRegistry.AtomRegistry,
  atoms: ReturnType<typeof createServerEnvironmentAtoms>,
  environmentId: EnvironmentId,
) {
  yield* AtomRegistry.mount(registry, atoms.configProjection({ environmentId, input: {} }));
  yield* AtomRegistry.mount(registry, atoms.configValueAtom(environmentId));
  yield* Story.awaitAtom(
    registry,
    atoms.configProjection({ environmentId, input: {} }),
    (result) => AsyncResult.isSuccess(result) && result.value.source === "live",
  );
  return yield* Story.awaitAtom(
    registry,
    atoms.configValueAtom(environmentId),
    (config): config is ServerConfig => config !== null,
  );
});

const reconnectHost = Effect.fn("ServerLifecycleStory.reconnectHost")(function* (
  state: Story.ClientStoryState,
  host: Story.HostRef,
  code = 1012,
) {
  const before = yield* state.currentState(host.environmentId);
  const nextGeneration = (before?.generation ?? 0) + 1;
  state.host(host).dropSockets({ code });
  yield* state.awaitState(host.environmentId, (s) => s.phase === "backoff");
  yield* TestClock.adjust("2 seconds");
  yield* state.awaitState(
    host.environmentId,
    (s) => s.phase === "connected" && s.generation >= nextGeneration,
  );
});

const pushSettings = Effect.fn("ServerLifecycleStory.pushSettings")(function* (
  h: FakeHost,
  registry: AtomRegistry.AtomRegistry,
  atoms: ReturnType<typeof createServerEnvironmentAtoms>,
  environmentId: EnvironmentId,
  next: ServerSettings,
) {
  h.serverConfig = { ...h.serverConfig, settings: next };
  h.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings: next } });
  yield* Story.awaitAtom(
    registry,
    atoms.settingsValueAtom(environmentId),
    (current) => current !== null && sameServerSettings(current, next),
  );
});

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

const withFakeSetTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      // `refreshEveryUntilFinal` in `src/state/runtime.ts` schedules polling with global `setTimeout`.
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      return yield* effect;
    }),
  );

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

const UNCOMMITTED_RESUME = {
  status: "failed",
  stage: "resuming",
  fromVersion: "0.0.30",
  targetVersion: "0.0.31",
  message: "The service launcher resumed without committing the requested server version.",
} as const;

describe("Spec: Server Config, Lifecycle, Updates, Telemetry, and MCP/Tools", () => {
  it.effect(
    "covers accepted server update recovery matrix across methods, loss modes, track mismatch, and cancel",
    () => {
      const defineUpdateHost = (
        id: string,
        serverSelfUpdate: "boot-service" | "respawn" | "desktop-managed",
        serverSelfUpdateProgress = true,
      ) =>
        Story.Host.define(id, {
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

      const bootHost = defineUpdateHost("env-update-boot", "boot-service");
      const respawnHost = defineUpdateHost("env-update-respawn", "respawn");
      const desktopStreamHost = defineUpdateHost("env-update-desktop-stream", "desktop-managed");
      const desktopUnaryHost = defineUpdateHost(
        "env-update-desktop-unary",
        "desktop-managed",
        false,
      );
      const hosts = [bootHost, respawnHost, desktopStreamHost, desktopUnaryHost] as const;

      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });

      const story = Story.make({ name: "server-update-recovery-matrix", hosts });

      return story(
        ...hosts.flatMap((host) => [
          Story.Client.registerBearer(host),
          Story.Client.awaitConnected(host, { minGeneration: 1 }),
        ]),
        Story.do("exercise every update recovery branch over real WS RPC", (state) =>
          Effect.gen(function* () {
            const { atoms } = yield* makeServerAtoms(state);
            const registry = yield* Story.atomRegistry();
            for (const host of hosts) {
              yield* awaitLiveConfig(registry, atoms, host.environmentId);
            }

            const runCase = Effect.fn("UpdateMatrix.runCase")(function* (scenario: {
              readonly host: Story.HostRef;
              readonly loss:
                | "cancel"
                | "no_progress"
                | "server_error"
                | "interrupt"
                | "socket"
                | "track_mismatch";
              readonly unary?: boolean;
              readonly resumes: boolean;
            }) {
              const { host, loss, unary = false, resumes } = scenario;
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
                    } else if (loss === "server_error") {
                      socket.sendExitFail(
                        request.id,
                        encodeUpdateError(
                          new ServerSelfUpdateError({ reason: "Archive verification failed." }),
                        ),
                      );
                    } else if (loss === "track_mismatch") {
                      socket.sendExitFail(request.id, encodeUpdateError(trackMismatch));
                    } else {
                      h.dropSockets({ code: 1006 });
                    }
                  }),
              );

              const stateAtom = serverUpdateStateAtom(host.environmentId);
              const beforeGeneration =
                (yield* state.currentState(host.environmentId))?.generation ?? 0;
              const pendingFiber = yield* forkServerUpdateCommand(
                registry,
                atoms,
                host.environmentId,
                "0.0.31",
              );
              const awaitPending = Fiber.join(pendingFiber);

              if (!unary && loss !== "no_progress") {
                yield* Deferred.await(progressSent);
                yield* Story.awaitAtom(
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
                    (s) => s.phase === "connected" && s.generation >= beforeGeneration + 1,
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
                  // Socket teardown interrupts the in-flight stream before SocketCloseError propagates;
                  // desktop-managed does not resume and interrupt-only exits reset to idle.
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
              expect(AsyncResult.isSuccess(yield* awaitPending)).toBe(true);
              expect(registry.get(stateAtom)).toEqual({ status: "idle" });
            });

            for (const scenario of [
              { host: bootHost, loss: "cancel", resumes: false },
              { host: bootHost, loss: "no_progress", resumes: false },
              { host: bootHost, loss: "server_error", resumes: false },
              { host: bootHost, loss: "interrupt", resumes: true },
              { host: bootHost, loss: "socket", resumes: true },
              { host: respawnHost, loss: "socket", resumes: true },
              { host: desktopStreamHost, loss: "track_mismatch", resumes: false },
              { host: desktopUnaryHost, loss: "track_mismatch", unary: true, resumes: false },
              { host: desktopStreamHost, loss: "socket", resumes: false },
            ] as const) {
              yield* runCase(scenario);
            }
          }),
        ),
      );
    },
  );

  it.effect(
    "enforces launcher uncommitted-resume failure and waits for outcome across baseline-to-request reconnect",
    () => {
      const host = Story.Host.define("env-launcher-resume", {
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
      const story = Story.make({ name: "launcher-update-resume-semantics", hosts: [host] });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "verify uncommitted replacement failure and baseline-to-request supervisor reconnect",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              let interceptBaseline = false;
              let baselineClosing = yield* Deferred.make<void>();
              let reconnectedGate = yield* Deferred.make<void>();

              const observerLayer = Layer.succeed(EnvironmentRpcSubscriptionObserver, {
                observe: Effect.fn("EnvironmentRpcSubscriptionObserver.observe")((subscription) =>
                  Effect.succeed(
                    subscription.method === WS_METHODS.subscribeServerLifecycle && interceptBaseline
                      ? Effect.suspend(() => {
                          interceptBaseline = false;
                          return Deferred.succeed(baselineClosing, undefined).pipe(
                            Effect.andThen(Deferred.await(reconnectedGate)),
                          );
                        })
                      : Effect.void,
                  ),
                ),
              });

              const { atoms } = yield* makeServerAtoms(state, undefined, observerLayer);
              const registry = yield* Story.atomRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);
              const updateStateAtom = serverUpdateStateAtom(host.environmentId);

              const installHandlers = (
                resumeSubscribed: Deferred.Deferred<void>,
                secondReadyAt: string,
                finalOutcome: ServerSelfUpdateOutcome | undefined,
                requestSockets: Array<number>,
              ) => {
                let acknowledged = false;
                h.setRpcHandler(WS_METHODS.serverUpdateServerWithProgress, ({ socket, request }) =>
                  Effect.sync(() => {
                    acknowledged = true;
                    requestSockets.push(h.sockets.indexOf(socket));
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
                              makeReadyEvent(h.descriptor, "0.0.30", secondReadyAt),
                            ),
                          ]);
                          yield* Effect.sleep("1 minute");
                          socket.sendChunk(request.id, [
                            encodeLifecycleEvent(
                              makeReadyEvent(
                                h.descriptor,
                                "0.0.31",
                                "2026-08-01T00:05:00.000Z",
                                finalOutcome,
                              ),
                            ),
                          ]);
                          return yield* Effect.never;
                        }),
                      );
                    }),
                );
              };

              // 1. Replacement server returning without matching updateOutcome fails promptly.
              const uncommittedSub = yield* Deferred.make<void>();
              installHandlers(uncommittedSub, "2026-08-01T00:00:00.000Z", undefined, []);
              const uncommittedFiber = yield* forkServerUpdateCommand(
                registry,
                atoms,
                host.environmentId,
                "0.0.31",
              );
              yield* Deferred.await(uncommittedSub);
              yield* TestClock.adjust("1 second");
              yield* Effect.yieldNow;
              expect(registry.get(updateStateAtom)).toMatchObject({
                status: "running",
                stage: "resuming",
              });
              yield* TestClock.adjust("1 minute");
              expect(AsyncResult.isFailure(yield* Fiber.join(uncommittedFiber))).toBe(true);
              expect(registry.get(updateStateAtom)).toEqual(UNCOMMITTED_RESUME);

              // 2. Real supervisor reconnect between baseline lifecycle read and update request.
              baselineClosing = yield* Deferred.make<void>();
              reconnectedGate = yield* Deferred.make<void>();
              interceptBaseline = true;
              const reconnectSub = yield* Deferred.make<void>();
              const updateRequestSockets: Array<number> = [];
              installHandlers(
                reconnectSub,
                "2026-08-01T00:01:00.000Z",
                {
                  id: "update-1",
                  fromVersion: "0.0.30",
                  targetVersion: "0.0.31",
                  status: "committed",
                },
                updateRequestSockets,
              );

              const reconnectFiber = yield* forkServerUpdateCommand(
                registry,
                atoms,
                host.environmentId,
                "0.0.31",
              );
              yield* Deferred.await(baselineClosing);
              yield* reconnectHost(state, host, 1012);
              yield* Deferred.succeed(reconnectedGate, undefined);

              yield* Deferred.await(reconnectSub);
              expect(updateRequestSockets).toEqual([1]);

              yield* TestClock.adjust("1 second");
              yield* Effect.yieldNow;
              expect(registry.get(updateStateAtom)).toMatchObject({
                status: "running",
                stage: "resuming",
              });
              yield* TestClock.adjust("1 minute");
              expect(AsyncResult.isSuccess(yield* Fiber.join(reconnectFiber))).toBe(true);
              expect(registry.get(updateStateAtom)).toEqual({ status: "idle" });
            }),
        ),
      );
    },
  );

  it.effect(
    "starts from cached config, writes only changed live projections, and caches provider machine catalogs by digest",
    () =>
      Effect.gen(function* () {
        const releaseClean = yield* Deferred.make<void>();
        const releaseDirty = yield* Deferred.make<void>();
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const codexId = ProviderInstanceId.make("codex");
        const cursorId = ProviderInstanceId.make("cursor");
        const slashCommands = [{ name: "compact" }];
        const providersFor = (claudeDigest = "d1") => [
          makeProvider("claudeAgent", "claudeAgent", { catalogDigest: claudeDigest }),
          makeProvider("codex", "codex", { catalogDigest: "c1" }),
          makeProvider("cursor", "cursor", { catalogDigest: "t1" }),
        ];

        const cleanHost = Story.Host.define("env-config-clean", {
          label: "Clean Cache Host",
          httpBaseUrl: "https://clean-cache.example.test",
          serverConfig: {
            keybindingsConfigPath: "/cached/keybindings.json",
            providers: providersFor("d1"),
          },
        });
        const dirtyHost = Story.Host.define("env-config-dirty", {
          label: "Dirty Cache Host",
          httpBaseUrl: "https://dirty-cache.example.test",
          serverConfig: { keybindingsConfigPath: "/live/keybindings.json" },
        });

        const story = Story.make({
          name: "config-cache-persistence-and-catalog-digests",
          hosts: [cleanHost, dirtyHost],
        });

        yield* story(
          Story.do("seed serverConfigCache and defer live config snapshots", (state) => {
            const clean = state.host(cleanHost);
            const dirty = state.host(dirtyHost);
            state.storage.serverConfigCache.set(
              cleanHost.environmentId,
              makeDefaultServerConfig(clean.descriptor, {
                keybindingsConfigPath: "/cached/keybindings.json",
                providers: providersFor("d1"),
              }),
            );
            state.storage.serverConfigCache.set(
              dirtyHost.environmentId,
              makeDefaultServerConfig(dirty.descriptor, {
                keybindingsConfigPath: "/cached/keybindings.json",
              }),
            );
            clean.setDeferInitialConfig(releaseClean);
            dirty.setDeferInitialConfig(releaseDirty);
          }),
          Story.Client.registerBearer(cleanHost),
          Story.Client.registerBearer(dirtyHost),
          Story.do(
            "hydrate from cache, verify dirty-only persistence, and exercise catalog digest caching",
            (state) =>
              Effect.gen(function* () {
                const clean = state.host(cleanHost);
                const { atoms } = yield* makeServerAtoms(state, {
                  environmentThemes: true,
                  usageLimitSources: true,
                  providerCatalogDigests: true,
                });
                const registry = yield* Story.atomRegistry();
                const cleanProjection = atoms.configProjection({
                  environmentId: cleanHost.environmentId,
                  input: {},
                });
                const dirtyProjection = atoms.configProjection({
                  environmentId: dirtyHost.environmentId,
                  input: {},
                });
                yield* AtomRegistry.mount(registry, cleanProjection);
                yield* AtomRegistry.mount(registry, dirtyProjection);

                // Both hydrate immediately from cache with zero saves.
                for (const projection of [cleanProjection, dirtyProjection]) {
                  const cached = yield* Story.awaitAtom(
                    registry,
                    projection,
                    (result) => AsyncResult.isSuccess(result) && result.value.source === "cache",
                  );
                  expect(AsyncResult.getOrThrow(cached).config.keybindingsConfigPath).toBe(
                    "/cached/keybindings.json",
                  );
                }
                expect(state.storage.counters.serverConfigSaves).toBe(0);

                // Unchanged live config does not persist.
                yield* Deferred.succeed(releaseClean, undefined);
                yield* state.awaitState(cleanHost.environmentId, (s) => s.phase === "connected");
                const cleanLive = yield* Story.awaitAtom(
                  registry,
                  cleanProjection,
                  (result) => AsyncResult.isSuccess(result) && result.value.source === "live",
                );
                expect(AsyncResult.getOrThrow(cleanLive).config.keybindingsConfigPath).toBe(
                  "/cached/keybindings.json",
                );
                yield* TestClock.adjust("10 seconds");
                yield* Effect.yieldNow;
                expect(state.storage.counters.serverConfigSaves).toBe(0);

                // Changed live config persists once.
                yield* Deferred.succeed(releaseDirty, undefined);
                yield* state.awaitState(dirtyHost.environmentId, (s) => s.phase === "connected");
                const dirtyLive = yield* Story.awaitAtom(
                  registry,
                  dirtyProjection,
                  (result) => AsyncResult.isSuccess(result) && result.value.source === "live",
                );
                expect(AsyncResult.getOrThrow(dirtyLive).config.keybindingsConfigPath).toBe(
                  "/live/keybindings.json",
                );
                yield* TestClock.adjust("10 seconds");
                yield* Effect.yieldNow;
                expect(state.storage.counters.serverConfigSaves).toBe(1);
                expect(
                  state.storage.serverConfigCache.get(dirtyHost.environmentId)
                    ?.keybindingsConfigPath,
                ).toBe("/live/keybindings.json");

                // Provider machine-catalog digest caching on cleanHost.
                let nextRefreshProviders: ServerConfig["providers"] = [];
                clean.setRpcHandler(WS_METHODS.serverRefreshProviders, ({ socket, request }) =>
                  Effect.sync(() => {
                    decodeRefreshProvidersInput(request.payload);
                    socket.sendExitSuccess(
                      request.id,
                      encodeProviderUpdated({ providers: nextRefreshProviders }),
                    );
                  }),
                );

                const configAtom = atoms.configValueAtom(cleanHost.environmentId);
                yield* AtomRegistry.mount(registry, configAtom);

                const refreshProvider = (
                  instanceId: ProviderInstanceId,
                  provider: ServerConfig["providers"][number],
                ) => {
                  nextRefreshProviders = [provider];
                  return atoms.refreshProviders.run(registry, {
                    environmentId: cleanHost.environmentId,
                    input: { instanceId, cwd: "/repo" },
                  });
                };

                yield* refreshProvider(
                  claudeId,
                  makeProvider("claudeAgent", "claudeAgent", {
                    catalogDigest: "d1",
                    slashCommands,
                  }),
                );
                const loaded = yield* Story.awaitAtom(
                  registry,
                  configAtom,
                  (cfg) => cfg?.providers[0]?.loadedCatalogDigest === "d1",
                );
                expect(loaded?.providers[0]?.slashCommands).toEqual(slashCommands);

                yield* TestClock.adjust("10 seconds");
                yield* Effect.yieldNow;
                expect(
                  state.storage.serverConfigCache.get(cleanHost.environmentId)?.providers[0],
                ).toMatchObject({ slashCommands, loadedCatalogDigest: "d1" });

                // Cached digest survives reconnect.
                yield* reconnectHost(state, cleanHost, 1012);
                const reconnectedSnapshot: ServerConfig = {
                  ...clean.serverConfig,
                  keybindingsConfigPath: "/reconnected/keybindings.json",
                  providers: providersFor("d1"),
                };
                clean.serverConfig = reconnectedSnapshot;
                clean.pushServerConfig({
                  version: 1,
                  type: "snapshot",
                  config: reconnectedSnapshot,
                });
                const reconnected = yield* Story.awaitAtom(
                  registry,
                  configAtom,
                  (cfg) => cfg?.keybindingsConfigPath === "/reconnected/keybindings.json",
                );
                expect(reconnected?.providers[0]).toMatchObject({
                  slashCommands,
                  loadedCatalogDigest: "d1",
                });

                // Stale digest (d0) is ignored; newer digest (d2) is buffered until config advances.
                yield* refreshProvider(
                  claudeId,
                  makeProvider("claudeAgent", "claudeAgent", {
                    catalogDigest: "d0",
                    slashCommands: [{ name: "old" }],
                  }),
                );
                yield* refreshProvider(
                  codexId,
                  makeProvider("codex", "codex", { catalogDigest: "c1" }),
                );
                const afterOld = yield* Story.awaitAtom(
                  registry,
                  configAtom,
                  (cfg) => cfg?.providers[1]?.loadedCatalogDigest === "c1",
                );
                expect(afterOld?.providers[0]).toMatchObject({
                  slashCommands,
                  loadedCatalogDigest: "d1",
                });

                const newerCommands = [{ name: "new" }];
                yield* refreshProvider(
                  claudeId,
                  makeProvider("claudeAgent", "claudeAgent", {
                    catalogDigest: "d2",
                    slashCommands: newerCommands,
                  }),
                );
                yield* refreshProvider(
                  cursorId,
                  makeProvider("cursor", "cursor", { catalogDigest: "t1" }),
                );
                const kept = yield* Story.awaitAtom(
                  registry,
                  configAtom,
                  (cfg) => cfg?.providers[2]?.loadedCatalogDigest === "t1",
                );
                expect(kept?.providers[0]).toMatchObject({ loadedCatalogDigest: "d1" });

                const advancedConfig: ServerConfig = {
                  ...clean.serverConfig,
                  providers: providersFor("d2"),
                };
                clean.serverConfig = advancedConfig;
                clean.pushServerConfig({ version: 1, type: "snapshot", config: advancedConfig });
                const advanced = yield* Story.awaitAtom(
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
      }),
  );

  it.effect(
    "shares one subscribeServerLifecycle stream, resets welcome on reconnect, and polls liveHostResources every 15s",
    () => {
      const host = Story.Host.define("env-lifecycle-and-resources", {
        label: "Lifecycle Host",
        httpBaseUrl: "https://lifecycle.example.test",
      });
      const story = Story.make({ name: "lifecycle-stream-and-host-resources", hosts: [host] });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "verify shared lifecycle stream, welcome reset, and 15s resource polling",
          (state) =>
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
                    const isFirst = subscribeCalls === 1;
                    const queue = isFirst ? firstEvents : secondEvents;
                    yield* Deferred.succeed(
                      isFirst ? firstSubscribed : secondSubscribed,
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
              const registry = yield* Story.atomRegistry();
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

              const welcomeReceived = yield* Story.awaitAtom(
                registry,
                welcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.cwd === firstWelcome.cwd,
              ).pipe(Effect.forkChild);
              const outcomeReceived = yield* Story.awaitAtom(
                registry,
                outcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.id === outcome.id,
              ).pipe(Effect.forkChild);
              const migrationReceived = yield* Story.awaitAtom(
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

              // Reconnect resets welcome to Initial, opens a fresh lifecycle stream, and ignores stale queue events.
              const cleared = yield* Story.awaitAtom(
                registry,
                welcomeAtom,
                AsyncResult.isInitial,
              ).pipe(Effect.forkChild);
              yield* reconnectHost(state, host, 1012);
              yield* Deferred.await(secondSubscribed);
              yield* Fiber.join(cleared);
              expect(subscribeCalls).toBe(2);

              const reconnectedWelcome = yield* Story.awaitAtom(
                registry,
                welcomeAtom,
                (result) => AsyncResult.isSuccess(result) && result.value.cwd === secondWelcome.cwd,
              ).pipe(Effect.forkChild);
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

              // Scoped 15s liveHostResources polling stops immediately on unmount.
              yield* withFakeSetTimeout(
                Effect.gen(function* () {
                  let reads = 0;
                  h.setRpcHandler(WS_METHODS.serverGetHostResources, ({ socket, request }) =>
                    Effect.sync(() => {
                      socket.sendExitSuccess(
                        request.id,
                        encodeHostResources({
                          sampledAt: reads++,
                          cpuUtilization: 0.25,
                          cpuCount: 8,
                          availableMemoryBytes: 8_000,
                          totalMemoryBytes: 16_000,
                        }),
                      );
                    }),
                  );

                  const live = atoms.liveHostResources(target);
                  const unmount = registry.mount(live);
                  expect((yield* Story.awaitAtomSuccess(registry, live)).sampledAt).toBe(0);
                  expect(reads).toBe(1);

                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
                  expect(reads).toBe(1);
                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(9_999));
                  expect(reads).toBe(1);

                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
                  expect(
                    (yield* Story.awaitAtomSuccess(registry, live, (v) => v.sampledAt === 1))
                      .sampledAt,
                  ).toBe(1);
                  expect(reads).toBe(2);

                  unmount();
                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
                  expect(reads).toBe(2);
                }),
              );
            }),
        ),
      );
    },
  );

  it.effect(
    "selectively invalidates toolsList, mcpGatewayServers, and mcpServerIcons on config changes and revision bumps",
    () => {
      const baseProvider = makeProvider("codex", "codex", {
        checkedAt: "2026-01-01T00:00:00.000Z",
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
        mcpGatewayEnabled: false,
        projectSettingsOverrides: {},
        secretProviders: {},
        mcpServers: {
          linear: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.linear.app/v1", headers: [] },
          },
        },
      };
      const host = Story.Host.define("env-mcp-and-tools", {
        label: "MCP & Tools Host",
        httpBaseUrl: "https://mcp.example.test",
        serverConfig: { providers: [baseProvider], settings: baseSettings },
      });
      const story = Story.make({
        name: "mcp-icons-and-tools-selective-invalidation",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("exercise selective triggers, revision bumps, and unmount/remount", (state) =>
          Effect.gen(function* () {
            const h = state.host(host);
            let toolsCalls = 0;
            let gatewayCalls = 0;
            let iconCalls = 0;

            h.setRpcHandler(WS_METHODS.toolsList, ({ socket, request }) =>
              Effect.sync(() => {
                toolsCalls += 1;
                socket.sendExitSuccess(request.id, encodeToolsList({ mcpServers: [], skills: [] }));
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

            const { atoms } = yield* makeServerAtoms(state, { usageLimitSources: true });
            const registry = yield* Story.atomRegistry({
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

            const target = { environmentId: host.environmentId, input: {} };
            const toolsAtom = atoms.toolsList(target);
            const gatewayAtom = atoms.mcpGatewayServers(target);
            const iconsAtom = atoms.mcpServerIcons(target);
            yield* AtomRegistry.mount(registry, toolsAtom);
            yield* AtomRegistry.mount(registry, iconsAtom);
            let unmountGateway = registry.mount(gatewayAtom);
            yield* Effect.addFinalizer(() => Effect.sync(() => unmountGateway()));

            yield* Story.awaitAtomSuccess(registry, toolsAtom);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, iconsAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 1,
              gatewayCalls: 1,
              iconCalls: 1,
            });

            // Unrelated config churn leaves all three queries untouched.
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
            yield* Story.awaitAtom(
              registry,
              atoms.configValueAtom(host.environmentId),
              (cfg) => cfg?.settings.defaultAutoPull === true,
            );
            yield* Effect.yieldNow;
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 1,
              gatewayCalls: 1,
              iconCalls: 1,
            });

            // Skill toggle refetches only toolsList.
            const skillToggled: ServerSettings = {
              ...baseSettings,
              defaultAutoPull: true,
              disabledSkills: ["skill-a"],
            };
            yield* pushSettings(h, registry, atoms, host.environmentId, skillToggled);
            yield* Story.awaitAtomSuccess(registry, toolsAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 2,
              gatewayCalls: 1,
              iconCalls: 1,
            });

            // Toggling mcpGatewayEnabled refetches only mcpGatewayServers.
            const gatewayEnabled: ServerSettings = { ...skillToggled, mcpGatewayEnabled: true };
            yield* pushSettings(h, registry, atoms, host.environmentId, gatewayEnabled);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 2,
              gatewayCalls: 2,
              iconCalls: 1,
            });

            // Changing an MCP HTTP URL refreshes gateway servers, server icons, and toolsList.
            const v2Settings: ServerSettings = {
              ...gatewayEnabled,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v2", headers: [] },
                },
              },
            };
            yield* pushSettings(h, registry, atoms, host.environmentId, v2Settings);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, iconsAtom);
            yield* Story.awaitAtomSuccess(registry, toolsAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 3,
              gatewayCalls: 3,
              iconCalls: 2,
            });

            // Sign-in completion and manual revision bump refresh gateway + icons, leaving tools untouched.
            yield* atoms.mcpGatewaySignInComplete.run(registry, {
              environmentId: host.environmentId,
              input: {
                server: "linear",
                callbackUrl: "http://127.0.0.1:4321/callback?code=ok",
              },
            });
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, iconsAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 3,
              gatewayCalls: 4,
              iconCalls: 3,
            });

            bumpMcpGatewayRevision(registry, host.environmentId);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, iconsAtom);
            expect({ toolsCalls, gatewayCalls, iconCalls }).toEqual({
              toolsCalls: 3,
              gatewayCalls: 5,
              iconCalls: 4,
            });

            // Remounting while fresh after trigger disposal does not refetch; change while unmounted refetches once on remount.
            const flushMicrotasks = Effect.promise(() =>
              Promise.resolve().then(() => Promise.resolve()),
            );
            unmountGateway();
            yield* flushMicrotasks;
            unmountGateway = registry.mount(gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            expect(gatewayCalls).toBe(5);

            unmountGateway();
            unmountGateway = () => {};
            yield* flushMicrotasks;
            yield* pushSettings(h, registry, atoms, host.environmentId, {
              ...v2Settings,
              defaultAutoPull: false,
              mcpGatewayEnabled: false,
            });
            yield* Effect.yieldNow;
            expect(gatewayCalls).toBe(5);

            unmountGateway = registry.mount(gatewayAtom);
            yield* Story.awaitAtomSuccess(registry, gatewayAtom);
            expect(gatewayCalls).toBe(6);
          }),
        ),
      );
    },
  );

  it.effect(
    "merges incremental leading/trailing buckets and falls back to full reads for resourceTelemetryHistory and processResourceHistory",
    () => {
      const host = Story.Host.define("env-telemetry-history", {
        label: "Telemetry Host",
        httpBaseUrl: "https://telemetry.example.test",
      });
      const story = Story.make({ name: "incremental-resource-telemetry-histories", hosts: [host] });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "verify initial, incremental merge, and full-read fallback for both histories",
          (state) =>
            withFakeSetTimeout(
              Effect.gen(function* () {
                const h = state.host(host);
                const { atoms } = yield* makeServerAtoms(state);
                const registry = yield* Story.atomRegistry();
                const baseMs = Date.parse("2026-06-17T12:00:00.000Z");

                const makeBucket = (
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

                for (const [atomKey, method] of [
                  ["resourceTelemetryHistory", WS_METHODS.serverGetResourceTelemetryHistory],
                  ["processResourceHistory", WS_METHODS.serverGetProcessResourceHistory],
                ] as const) {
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
                  ) => {
                    const base = {
                      readAt: DateTime.makeUnsafe(baseMs + readAtOffsetMs),
                      windowMs: 60_000,
                      bucketMs: 10_000,
                      sampleIntervalMs: 1_000,
                      retainedSampleCount,
                      topProcesses: [],
                      ...(incremental === undefined ? {} : { incremental }),
                    };
                    return atomKey === "resourceTelemetryHistory"
                      ? encodeTelemetryHistory({
                          ...base,
                          buckets: bucketSpecs.map(([s, e, cpu]) => ({
                            ...makeBucket(s, e, cpu),
                            ioReadBytes: 0,
                            ioWriteBytes: 0,
                          })),
                          health: TELEMETRY_HEALTH,
                        })
                      : encodeProcessHistory({
                          ...base,
                          totalCpuSecondsApprox: 1,
                          buckets: bucketSpecs.map(([s, e, cpu]) => makeBucket(s, e, cpu)),
                          error: Option.none(),
                        });
                  };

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
                  const first = yield* Story.awaitAtomSuccess(registry, history);
                  expect(requests[0]).toEqual({ windowMs: 60_000, bucketMs: 10_000 });
                  expect(first.buckets.map((b) => b.avgCpuPercent)).toEqual([
                    99, 10, 20, 30, 40, 50, 60,
                  ]);

                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
                  const merged = yield* Story.awaitAtomSuccess(
                    registry,
                    history,
                    (v) => v.buckets[0]?.avgCpuPercent === 12,
                  );
                  expect(requests[1]).toEqual({
                    windowMs: 60_000,
                    bucketMs: 10_000,
                    sinceTimestamp: baseMs + 60_000,
                  });
                  expect(merged.incremental).toBe(false);
                  expect(merged.buckets.map((b) => b.avgCpuPercent)).toEqual([
                    12, 10, 20, 30, 40, 50, 65,
                  ]);
                  expect(DateTime.toEpochMillis(merged.buckets[0]!.startedAt)).toBe(baseMs + 8_000);

                  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
                  const fallback = yield* Story.awaitAtomSuccess(
                    registry,
                    history,
                    (v) => v.buckets[0]?.avgCpuPercent === 15,
                  );
                  expect(requests[2]).toEqual({
                    windowMs: 60_000,
                    bucketMs: 10_000,
                    sinceTimestamp: baseMs + 60_000,
                  });
                  expect(requests[3]).toEqual({ windowMs: 60_000, bucketMs: 10_000 });
                  expect(fallback.buckets.map((b) => b.avgCpuPercent)).toEqual([
                    15, 20, 30, 40, 50, 66, 70,
                  ]);
                  expect(DateTime.toEpochMillis(fallback.buckets[0]!.startedAt)).toBe(
                    baseMs + 13_000,
                  );
                  unmount();
                }
              }),
            ),
        ),
      );
    },
  );
});
