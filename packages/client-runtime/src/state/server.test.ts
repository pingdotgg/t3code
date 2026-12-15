import {
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ServerSelfUpdateError,
  ProviderInstanceId,
  UsageDay,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleStreamEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  type UsageSummary,
  type UsageSummaryInput,
  WS_METHODS,
  ServerObservability,
  EnvironmentThemeId,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";
import { vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";
import { RpcClientError } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createServerEnvironmentAtoms,
  diagnosticsHistorySinceTimestamp,
  type FetchedMachineCatalog,
  hydrateUsageSummary,
  makeEnvironmentServerWelcomeState,
  makeEnvironmentServerConfigState,
  mergeIncrementalDiagnosticsBuckets,
  isLegacyUpdateHandoffLoss,
  recordFetchedWorkspaceSnapshot,
  withFetchedWorkspaceSnapshots,
  matchesServerUpdateReadyEvent,
  nudgeReconnectDuringUpdateRestart,
  resolveServerConfigValue,
  resolveServerWelcomeState,
  resolveServerUpdateProgressResult,
  resolveSpotlightExclusionControlState,
  serverUpdateStateAtom,
  serverUpdateFailureText,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
} from "./server.ts";
import { errorDisplayMessage, errorI18nMessage } from "../errors/translatable.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";
import { runAtomCommand } from "./runtime.ts";
import * as Schema from "effect/Schema";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: DEFAULT_SERVER_SETTINGS,
  environment: { capabilities: { environmentThemes: true, meituanIntegration: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

describe("update restart reconnect nudges", () => {
  it.effect("retries a desktop commit that was lost before delivery", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const ready = (serverVersion: string) =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-09-01T00:00:00.000Z",
            environment: { serverVersion },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      yield* Queue.offerAll(readyEvents, [ready("0.0.30"), ready("0.0.31")]);
      const retries = yield* Ref.make(0);
      const disconnect = new RpcClientError.RpcClientError({
        reason: new Socket.SocketCloseError({ code: 1006 }),
      });

      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (count) => count + 1).pipe(Effect.andThen(Effect.fail(disconnect))),
      );

      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );

  it.effect("retries rejected credentials only while the update restart is in progress", () =>
    Effect.gen(function* () {
      const retries = yield* Ref.make(0);

      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(retries, (count) => count + 1),
        interval: Duration.zero,
      });

      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );
});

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
    { loss: "socket", method: null, ssh: true, resumes: true },
    { loss: "server_error", method: null, ssh: true, resumes: false },
  ] as const)("handles $loss with $method, unary=$unary and recovery=$resumes", (scenario) =>
    Effect.gen(function* () {
      const { loss, resumes } = scenario;
      const method = "method" in scenario ? scenario.method : "boot-service";
      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });
      const observing = yield* Deferred.make<void>();
      const cancelFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const oldReadyObserved = yield* Deferred.make<void>();
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const config = {
        ...CONFIG,
        environment: {
          ...CONFIG.environment,
          serverVersion: "0.0.30",
          capabilities: {
            serverSelfUpdate: method,
            serverSelfUpdateProgress: !("unary" in scenario),
          },
        },
      } as ServerConfig;
      const ready = (serverVersion: string) =>
        ({
          version: 1,
          sequence: 1,
          type: "ready",
          payload: { at: "2026-09-01T00:00:00.000Z", environment: { serverVersion } },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      let requested = false;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        // Before the request, a boot-service update reads the accepting server's ready.
        [WS_METHODS.subscribeServerLifecycle]: () =>
          requested
            ? Stream.fromEffect(Deferred.succeed(observing, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.fromQueue(readyEvents)),
                Stream.tap((event) =>
                  event.payload.environment.serverVersion === "0.0.30"
                    ? Deferred.succeed(oldReadyObserved, undefined)
                    : Effect.void,
                ),
              )
            : Stream.make(ready("0.0.30")).pipe(Stream.concat(Stream.never)),
        [WS_METHODS.serverUpdateServer]: () => Effect.fail(trackMismatch),
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              requested = true;
              return loss === "no_progress"
                ? Stream.empty
                : Stream.make({ type: "progress" as const, stage: "downloading" as const });
            }),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(
                loss === "cancel"
                  ? Effect.fiber.pipe(
                      Effect.flatMap((fiber) => Deferred.succeed(cancelFiber, fiber)),
                      Effect.andThen(Effect.never),
                    )
                  : loss === "interrupt"
                    ? Effect.interrupt
                    : Effect.fail(
                        loss === "server_error"
                          ? new ServerSelfUpdateError({
                              reason: "Archive verification failed.",
                            })
                          : loss === "track_mismatch"
                            ? trackMismatch
                            : new RpcClientError.RpcClientError({
                                reason: new Socket.SocketCloseError({ code: 1006 }),
                              }),
                      ),
              ),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
        _id,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        runStream,
        followStream: runStream,
        stateChanges: () => Stream.never,
        retryNow: () => Effect.void,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
          Layer.succeed(Persistence.EnvironmentCacheStore, {
            loadServerConfig: () => Effect.succeedNone,
          } as unknown as Persistence.EnvironmentCacheStore["Service"]),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(config),
        ...("ssh" in scenario
          ? {
              updateSshServer: () => {
                requested = true;
                return loss === "server_error"
                  ? Effect.fail(new ServerSelfUpdateError({ reason: "SSH download failed" }))
                  : Effect.succeed({ targetVersion: "0.0.31", method: "respawn" as const });
              },
            }
          : {}),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const pending = runAtomCommand(
        registry,
        atoms.updateServer,
        { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
        { reportFailure: false, reportDefect: false },
      );
      if (loss === "cancel") {
        yield* Fiber.interrupt(yield* Deferred.await(cancelFiber));
        const cancelled = yield* Effect.promise(() => pending);
        expect(cancelled._tag).toBe("Failure");
        if (cancelled._tag === "Failure")
          expect(Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
        expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
          status: "idle",
        });
        expect(yield* Deferred.isDone(observing)).toBe(false);
        return;
      }
      const first = yield* Effect.raceFirst(
        Effect.promise(() => pending).pipe(Effect.as("settled")),
        Deferred.await(observing).pipe(Effect.as("observing")),
      );
      if (!resumes) {
        expect(first).toBe("settled");
        const failure = yield* Effect.promise(() => pending);
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failed = registry.get(serverUpdateStateAtom(TARGET.environmentId));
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
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
      });
      yield* Queue.offer(readyEvents, ready("0.0.30"));
      yield* Deferred.await(oldReadyObserved);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
      });
      yield* Queue.offer(readyEvents, ready("0.0.31"));
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => pending))).toBe(true);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
        status: "idle",
      });
    }),
  );
});

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(TARGET.environmentId);
  const running = {
    status: "running",
    stage: "downloading",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } as const;
  const unmount = registry.mount(stateAtom);
  registry.set(stateAtom, running);
  unmount();

  expect(registry.get(stateAtom)).toEqual(running);
  registry.dispose();
});

const makeConfigPersistenceHarness = Effect.fn("test.makeConfigPersistenceHarness")(function* (
  saveServerConfig: Persistence.EnvironmentCacheStore["Service"]["saveServerConfig"],
  machineCatalogs?: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>>,
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  const client = {
    [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () =>
      Effect.succeedSome({ ...CONFIG, keybindingsConfigPath: "/cached/keybindings.json" }),
    saveServerConfig,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const state = yield* makeEnvironmentServerConfigState(
    { environmentThemes: true, usageLimitSources: true },
    machineCatalogs,
  ).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
  );
  const send = Effect.fn("test.sendConfigEvent")(function* (event: ServerConfigStreamEvent) {
    yield* Queue.offer(events, event);
    return yield* SubscriptionRef.changes(state).pipe(
      Stream.filter(Option.isSome),
      Stream.map((value) => value.value),
      Stream.filter((projection) => projection.latestEvent === event),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });
  return { send, state };
});

describe("server state projection", () => {
  it.effect.each([
    {
      key: "display days",
      environmentPatch: { remoteBranchDisplayDays: 7 },
      projectPatch: { remoteBranchDisplayDays: 0 },
    },
    {
      key: "merged branch visibility",
      environmentPatch: { hideMergedRemoteBranches: false },
      projectPatch: { hideMergedRemoteBranches: true },
    },
  ])(
    "invalidates branch lists when $key changes globally or for a project",
    ({ environmentPatch, projectPatch }) =>
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        const harness = yield* makeConfigPersistenceHarness(() => Effect.void);
        const cacheState = vcsRefsCacheStateAtom({ environmentId: TARGET.environmentId });
        const sendSettings = (settings: ServerConfig["settings"]) =>
          harness.send({ version: 1, type: "settingsUpdated", payload: { settings } });
        yield* sendSettings({ ...CONFIG.settings, ...environmentPatch });
        expect(registry.get(cacheState)).toEqual({ revision: 1, persistedCacheReadable: false });
        const settings = {
          ...CONFIG.settings,
          ...environmentPatch,
          projectSettingsOverrides: {
            [ProjectId.make("remote-days")]: projectPatch,
          },
        };
        yield* sendSettings(settings);
        expect(registry.get(cacheState).revision).toBe(2);
        yield* sendSettings({ ...settings, branchNamePrefix: "feature" });
        expect(registry.get(cacheState).revision).toBe(2);
        yield* sendSettings({ ...settings, projectSettingsOverrides: {} });
        expect(registry.get(cacheState).revision).toBe(3);
      }).pipe(Effect.scoped, Effect.provide(AtomRegistry.layer)),
  );
  it.effect("skips duplicate keybinding saves but persists changed keybindings", () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
      const keybindingsEvent = (key: string): ServerConfigStreamEvent => ({
        version: 1,
        type: "keybindingsUpdated",
        payload: {
          keybindings: [
            {
              command: "terminal.toggle",
              shortcut: {
                key,
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
            },
          ],
          issues: [],
        },
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeConfigPersistenceHarness((_id, config) =>
            Ref.update(saved, (values) => [...values, config]),
          );
          const first = yield* h.send(keybindingsEvent("p"));
          yield* TestClock.adjust("500 millis");
          expect(yield* Ref.get(saved)).toEqual([first.config]);

          yield* h.send(keybindingsEvent("p"));
          yield* TestClock.adjust("10 seconds");
          expect(yield* Ref.get(saved)).toEqual([first.config]);

          const changed = yield* h.send(keybindingsEvent("q"));
          yield* TestClock.adjust("10 seconds");
          expect(yield* Ref.get(saved)).toEqual([first.config, changed.config]);
        }),
      );
    }),
  );

  it.effect(
    "compares nested durable values independently of key order and omitted undefined fields",
    () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
        const observability = {
          logsDirectoryPath: "/synthetic/logs",
          localTracingEnabled: false,
          otlpTracesEnabled: false,
          otlpMetricsEnabled: false,
          otlpLogsEnabled: false,
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* makeConfigPersistenceHarness((_id, config) =>
              Ref.update(saved, (values) => [...values, config]),
            );
            const first = yield* h.send(snapshotEvent({ ...CONFIG, observability }));
            yield* TestClock.adjust("500 millis");
            const reordered = Object.fromEntries(
              Object.entries(observability).toReversed(),
            ) as typeof observability;
            for (const next of [
              { ...CONFIG, observability: reordered },
              { ...CONFIG, observability: { ...reordered, otlpTracesUrl: undefined } },
              { ...CONFIG, observability: { ...observability } },
            ]) {
              const encode = Schema.encodeEffect(Schema.fromJsonString(ServerObservability));
              expect(JSON.parse(yield* encode(next.observability))).toEqual(
                JSON.parse(yield* encode(observability)),
              );
              const projection = yield* h.send(snapshotEvent(next));
              expect(projection.config.observability).toEqual(next.observability);
              yield* TestClock.adjust("10 seconds");
              expect.soft(yield* Ref.get(saved)).toEqual([first.config]);
            }
            const writesBeforeChange = (yield* Ref.get(saved)).length;
            const changed = yield* h.send(
              snapshotEvent({
                ...CONFIG,
                observability: { ...observability, otlpTracesUrl: "https://traces.example.test" },
              }),
            );
            yield* TestClock.adjust("10 seconds");
            expect((yield* Ref.get(saved)).length).toBe(writesBeforeChange + 1);
            expect((yield* Ref.get(saved)).at(-1)).toEqual(changed.config);
          }),
        );
      }),
  );

  it.effect("saves provider check stamps at most every five minutes", () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
      const checked = (checkedAt: string, enabled = true) =>
        snapshotEvent({
          ...CONFIG,
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              enabled,
              checkedAt,
              usageLimits: { checkedAt },
            } as unknown as ServerConfig["providers"][number],
          ],
        });
      const savedStamps = Effect.map(Ref.get(saved), (configs) =>
        configs.map((config) => config.providers[0]?.checkedAt),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeConfigPersistenceHarness((_id, config) =>
            Ref.update(saved, (values) => [...values, config]),
          );
          yield* h.send(checked("2026-11-28T00:00:00.000Z"));
          yield* TestClock.adjust("10 seconds");
          yield* h.send(checked("2026-11-28T00:00:10.000Z"));
          yield* TestClock.adjust("10 seconds");
          expect(yield* savedStamps).toEqual(["2026-11-28T00:00:00.000Z"]);

          yield* h.send(checked("2026-11-28T00:00:20.000Z", false));
          yield* TestClock.adjust("10 seconds");
          expect(yield* savedStamps).toEqual([
            "2026-11-28T00:00:00.000Z",
            "2026-11-28T00:00:20.000Z",
          ]);

          yield* TestClock.adjust("5 minutes");
          yield* h.send(checked("2026-11-28T00:05:40.000Z", false));
          yield* TestClock.adjust("10 seconds");
          expect((yield* savedStamps).at(-1)).toBe("2026-11-28T00:05:40.000Z");
        }),
      );
    }),
  );

  it.effect("saves once across transient themes, usage sources and stall updates", () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeConfigPersistenceHarness((_id, config) =>
            Ref.update(saved, (values) => [...values, config]),
          );
          yield* h.send(snapshotEvent(CONFIG));
          yield* TestClock.adjust("500 millis");
          expect((yield* Ref.get(saved)).length).toBe(1);
          for (const event of [
            {
              version: 1,
              type: "environmentThemesUpdated",
              payload: {
                themes: [
                  {
                    id: EnvironmentThemeId.make("theme-test"),
                    name: "Test theme",
                    appearance: "dark",
                  },
                ],
              },
            },
            {
              version: 1,
              type: "usageLimitSourcesUpdated",
              payload: {
                sources: [
                  {
                    id: UsageLimitSourceId.make("source-test"),
                    kind: "cliproxy",
                    label: "Test source",
                    checkedAt: "2026-10-20T07:50:37.633Z",
                    accounts: [],
                  },
                ],
              },
            },
            snapshotEvent({
              ...CONFIG,
              lastEventLoopStall: {
                detectedAt: "2026-10-20T07:50:37.633Z",
                durationMs: 1000,
                loadAverage: 1,
                cpuCount: 8,
              },
            }),
          ] satisfies ReadonlyArray<ServerConfigStreamEvent>) {
            const projection = yield* h.send(event);
            expect(projection.latestEvent).toBe(event);
            if (event.type === "environmentThemesUpdated")
              expect(projection.config.environmentThemes).toEqual(event.payload.themes);
            if (event.type === "usageLimitSourcesUpdated")
              expect(projection.config.usageLimitSources).toEqual(event.payload.sources);
            yield* TestClock.adjust("10 seconds");
          }
        }),
      );
      expect(yield* Ref.get(saved)).toEqual([CONFIG]);
    }),
  );

  it.effect("caches the lists a cwd snapshot loaded for a catalog digest", () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
      const catalogs = yield* Queue.unbounded<ReadonlyArray<FetchedMachineCatalog>>();
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const otherInstanceId = ProviderInstanceId.make("codex");
      const thirdInstanceId = ProviderInstanceId.make("cursor");
      const slashCommands = [{ name: "compact" }];
      // What the server sends: a digest in place of the two lists.
      const snapshot = (catalogDigest = "d1") =>
        snapshotEvent({
          ...CONFIG,
          providers: [
            { instanceId, slashCommands: [], skills: [], catalogDigest },
            { instanceId: otherInstanceId, slashCommands: [], skills: [], catalogDigest: "c1" },
            { instanceId: thirdInstanceId, slashCommands: [], skills: [], catalogDigest: "t1" },
          ],
        } as unknown as ServerConfig);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeConfigPersistenceHarness(
            (_id, config) => Ref.update(saved, (values) => [...values, config]),
            Stream.fromQueue(catalogs),
          );
          yield* h.send(snapshot());
          yield* Queue.offer(catalogs, [{ instanceId, digest: "d1", slashCommands, skills: [] }]);
          const loaded = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers[0]),
            Stream.filter((provider) => provider?.loadedCatalogDigest === "d1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(loaded)?.slashCommands).toEqual(slashCommands);

          yield* TestClock.adjust("10 seconds");
          expect((yield* Ref.get(saved)).at(-1)?.providers[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reconnect sends the digest again, and the loaded lists stay.
          const reconnected = yield* h.send(snapshot());
          expect(reconnected.config.providers[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reply for an older catalog that lands late does not replace the current lists.
          const late = { instanceId, digest: "d0", slashCommands: [{ name: "old" }], skills: [] };
          yield* Queue.offer(catalogs, [late]);
          yield* Queue.offer(catalogs, [
            late,
            { instanceId: otherInstanceId, digest: "c1", slashCommands: [], skills: [] },
          ]);
          const settled = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers),
            Stream.filter((providers) => providers[1]?.loadedCatalogDigest === "c1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(settled)[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reply for a newer catalog can land before the config names its digest. It is
          // kept, and applies when the config does.
          const newer = { instanceId, digest: "d2", slashCommands: [{ name: "new" }], skills: [] };
          yield* Queue.offer(catalogs, [
            newer,
            { instanceId: thirdInstanceId, digest: "t1", slashCommands: [], skills: [] },
          ]);
          const kept = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers),
            Stream.filter((providers) => providers[2]?.loadedCatalogDigest === "t1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(kept)[0]).toMatchObject({ loadedCatalogDigest: "d1" });
          const advanced = yield* h.send(snapshot("d2"));
          expect(advanced.config.providers[0]).toMatchObject({
            slashCommands: newer.slashCommands,
            loadedCatalogDigest: "d2",
          });
        }),
      );
    }),
  );

  it("only treats a legacy transport interruption as an unacknowledged handoff", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({
              kind: "Unknown",
              cause: new Error("connection refused"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible protocol",
              cause: new Error("invalid response"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after the progress stream disconnects following completion", () => {
    const result = {
      targetVersion: "0.0.31",
      method: "respawn" as const,
    };
    const disconnect = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });

    return Effect.gen(function* () {
      const resumed = yield* resolveServerUpdateProgressResult(
        result.targetVersion,
        Option.some(result),
        Exit.fail(disconnect),
      );
      expect(resumed).toEqual(result);
    });
  });

  it.effect("correlates launcher outcomes and fails immediately after rollback", () =>
    Effect.gen(function* () {
      const result = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const ready = (status: "committed" | "rolled-back") =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment: { serverVersion: status === "committed" ? "0.0.31" : "0.0.30" },
            updateOutcome: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status,
              ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
            },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];

      expect(matchesServerUpdateReadyEvent(result, ready("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(result, ready("committed"));
      const rollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, ready("rolled-back")),
      );
      expect(rollback.message).toBe("prepared-timeout");
      const foreign = ready("rolled-back");
      const foreignRollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, {
          ...foreign,
          payload: {
            ...foreign.payload,
            updateOutcome: { ...foreign.payload.updateOutcome!, id: "manual-1" },
          },
        }),
      );
      expect(foreignRollback).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  it.effect("clears a welcome until the reconnected session sends its own", () =>
    Effect.gen(function* () {
      const firstEvents = yield* Queue.unbounded<{
        readonly type: "welcome" | "ready";
        readonly payload: unknown;
      }>();
      const secondEvents = yield* Queue.unbounded<{
        readonly type: "welcome" | "ready";
        readonly payload: unknown;
      }>();
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(firstEvents),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(secondEvents),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const supervisorSession = yield* SubscriptionRef.make(Option.some(firstSession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: supervisorSession,
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const firstWelcome = {
        environment: {} as ServerLifecycleWelcomePayload["environment"],
        cwd: "/first",
        projectName: "first",
      } as ServerLifecycleWelcomePayload;
      const secondWelcome = {
        environment: {} as ServerLifecycleWelcomePayload["environment"],
        cwd: "/second",
        projectName: "second",
      } as ServerLifecycleWelcomePayload;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* makeEnvironmentServerWelcomeState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          );
          const nextResolved = (
            predicate: (value: ServerLifecycleWelcomePayload | null) => boolean,
          ) =>
            SubscriptionRef.changes(state).pipe(
              Stream.map(resolveServerWelcomeState),
              Stream.filter(predicate),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );

          const first = yield* nextResolved((value) => value === firstWelcome).pipe(
            Effect.forkChild,
          );
          yield* Queue.offer(firstEvents, { type: "welcome", payload: firstWelcome });
          expect(yield* Fiber.join(first)).toBe(firstWelcome);

          const cleared = yield* nextResolved((value) => value === null).pipe(Effect.forkChild);
          yield* SubscriptionRef.set(supervisorSession, Option.some(secondSession));
          expect(yield* Fiber.join(cleared)).toBeNull();
          expect(resolveServerWelcomeState(yield* SubscriptionRef.get(state))).toBeNull();

          const second = yield* nextResolved((value) => value === secondWelcome).pipe(
            Effect.forkChild,
          );
          yield* Queue.offer(secondEvents, { type: "welcome", payload: secondWelcome });
          expect(yield* Fiber.join(second)).toBe(secondWelcome);
        }),
      );
    }),
  );

  it("prefers an active session config over cache until a live event arrives", () => {
    const config = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = config("cache", "0.0.29");
    const staleLive = config("stale-live", "0.0.29");
    const initial = config("session", "0.0.30");
    const live = config("live", "0.0.30");

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: staleLive,
          latestEvent: snapshotEvent(staleLive),
          source: "live",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it("keeps Meituan enabled on older servers that cannot manage the environment switch", () => {
    const legacy = {
      ...CONFIG,
      environment: { ...CONFIG.environment, capabilities: {} },
    } as ServerConfig;
    expect(resolveServerConfigValue(null, legacy)?.settings.meituanIntegrationEnabled).toBe(true);
    expect(resolveServerConfigValue(null, CONFIG)?.settings.meituanIntegrationEnabled).toBe(false);
  });

  it("merges fetched workspace snapshots only from servers that omit them", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const snapshot = (cwd: string, command: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: command }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snapshot>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snapshot("/a", "claude");
    const record = (
      current: Parameters<typeof recordFetchedWorkspaceSnapshot>[0],
      instanceId: ProviderInstanceId,
      fresh: boolean,
      reply: ServerConfig["providers"],
    ) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId, cwd: "/a", fresh },
        reply,
        provider(instanceId),
      );

    let fetched = record([], claude, false, [provider(claude, [claudeA])]);
    fetched = record(fetched, codex, false, [provider(codex, [snapshot("/a", "codex")])]);
    const merged = withFetchedWorkspaceSnapshots(
      configWith(true, [provider(claude), provider(codex)]),
      fetched,
    );
    expect(merged.providers[0]?.workspaceSnapshots).toEqual([claudeA]);
    // An unchanged answer keeps the cache, so config readers do not re-render.
    expect(
      record(fetched, claude, false, [
        provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA]),
      ]),
    ).toBe(fetched);

    // Health checks and usage updates leave the snapshot in place.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), checkedAt: "2026-10-25T00:09:00.000Z", usageLimits: {} },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);

    // New provider-wide commands, such as a live session's, retire the old snapshot.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A server rescan that changed the skills retires the snapshot fetched before it.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), workspaceRescannedAt: "2026-10-25T00:09:00.000Z" },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A catalog digest stands for the lists: loading them keeps the snapshot, a new digest retires it.
    const digested = (catalogDigest: string, slashCommands: ReadonlyArray<{ name: string }> = []) =>
      ({ ...provider(claude, undefined, slashCommands), catalogDigest }) as ReturnType<
        typeof provider
      >;
    const fetchedByDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    const snapshotsFor = (current: ReturnType<typeof provider>) =>
      withFetchedWorkspaceSnapshots(configWith(true, [current]), fetchedByDigest).providers[0]
        ?.workspaceSnapshots;
    expect(snapshotsFor(digested("d1", [{ name: "loaded" }]))).toEqual([claudeA]);
    expect(snapshotsFor(digested("d2"))).toBeUndefined();

    // Older servers send every snapshot and every drop; their config stands.
    const legacy = configWith(false, [provider(claude)]);
    expect(withFetchedWorkspaceSnapshots(legacy, fetched)).toBe(legacy);

    // A fresh scan drops the cwd's other provider snapshots, as the server does.
    expect(record(fetched, claude, true, [])).toEqual([]);
  });

  it.effect.each([true, false])(
    "starts from cached configuration and writes only a changed live projection (changed: %s)",
    (changed) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
        const client = {
          [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const savedConfigs = yield* Queue.unbounded<ServerConfig>();
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedSome(CONFIG),
          saveServerConfig: (_environmentId, config) => Queue.offer(savedConfigs, config),
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const state = yield* makeEnvironmentServerConfigState({}).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(Persistence.EnvironmentCacheStore, cache),
            );
            expect(Option.getOrThrow(yield* SubscriptionRef.get(state)).config).toBe(CONFIG);

            const live = changed
              ? { ...CONFIG, keybindingsConfigPath: "/live/keybindings.json" }
              : CONFIG;
            yield* Queue.offer(events, snapshotEvent(live));
            const projected = yield* SubscriptionRef.changes(state).pipe(
              Stream.filter((value) =>
                Option.match(value, {
                  onNone: () => false,
                  onSome: (projection) => projection.source === "live",
                }),
              ),
              Stream.runHead,
            );
            expect(Option.getOrThrow(Option.getOrThrow(projected)).config).toEqual(live);
          }),
        );

        const saved = yield* Queue.poll(savedConfigs);
        if (changed) {
          expect(Option.getOrThrow(saved).keybindingsConfigPath).toBe("/live/keybindings.json");
        } else {
          expect(Option.isNone(saved)).toBe(true);
        }
      }),
  );
});

describe("launcher update resume", () => {
  const UPDATE_CONFIG = {
    ...CONFIG,
    environment: {
      serverVersion: "0.0.30",
      capabilities: { serverSelfUpdate: "boot-service", serverSelfUpdateProgress: true },
    },
  } as unknown as ServerConfig;

  const ready = (at: string, serverVersion: string, updateOutcome?: ServerSelfUpdateOutcome) =>
    ({
      version: 1,
      sequence: 1,
      type: "ready",
      payload: { at, environment: { serverVersion }, ...(updateOutcome ? { updateOutcome } : {}) },
    }) as ServerLifecycleStreamEvent;
  const after = (delay: Duration.Input, event: ServerLifecycleStreamEvent) =>
    Stream.fromEffect(Effect.as(Effect.sleep(delay), event));
  const committed = (id: string, fromVersion: string, targetVersion: string) => ({
    id,
    fromVersion,
    targetVersion,
    status: "committed" as const,
  });
  const ACCEPTING = ready("2026-08-01T00:00:00.000Z", "0.0.30");
  const REPLACEMENT = ready("2026-08-01T00:05:00.000Z", "0.0.31");

  // Lifecycle subscriptions opened before the update is acknowledged reach the accepting
  // process; later ones reach whatever the host has become.
  const launchUpdate = Effect.fn("ServerUpdateTest.launchUpdate")(function* (host: {
    readonly accepting: Stream.Stream<ServerLifecycleStreamEvent>;
    readonly resumed: Stream.Stream<ServerLifecycleStreamEvent>;
    readonly reconnectAfterBaseline?: boolean;
  }) {
    const started = yield* Deferred.make<void>();
    const resumeSubscribed = yield* Deferred.make<void>();
    let acknowledged = false;
    const client = {
      [WS_METHODS.subscribeServerConfig]: () => Stream.never,
      [WS_METHODS.serverUpdateServerWithProgress]: () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(
              Effect.sync(() => {
                acknowledged = true;
                return {
                  type: "complete" as const,
                  result: {
                    targetVersion: "0.0.31",
                    method: "boot-service" as const,
                    updateId: "update-1",
                  },
                };
              }),
            ),
          ),
        ),
      [WS_METHODS.subscribeServerLifecycle]: () => {
        const events = acknowledged
          ? Deferred.succeed(resumeSubscribed, undefined).pipe(Effect.as(host.resumed))
          : Effect.succeed(host.accepting);
        const reconnect =
          !acknowledged && host.reconnectAfterBaseline === true
            ? SubscriptionRef.set(supervisor.session, Option.some(updateSession()))
            : Effect.void;
        return Stream.unwrap(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(events)),
        ).pipe(Stream.concat(Stream.never), Stream.ensuring(reconnect));
      },
    } as unknown as WsRpcProtocolClient;
    const updateSession = (): RpcSession => ({
      ...session(client),
      initialConfig: Effect.succeed(UPDATE_CONFIG),
    });
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(Option.some(updateSession())),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
    const run: Environments["run"] = (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runStream: Environments["runStream"] = (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const environments = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      runStream,
      followStream: runStream,
      stateChanges: () => Stream.never,
      retryNow: () => Effect.void,
    } as unknown as Environments);
    const cache = Persistence.EnvironmentCacheStore.of({
      loadShell: () => Effect.succeedNone,
      saveShell: () => Effect.void,
      loadThread: () => Effect.succeedNone,
      saveThread: () => Effect.void,
      removeThread: () => Effect.void,
      loadServerConfig: () => Effect.succeedNone,
      saveServerConfig: () => Effect.void,
      loadVcsRefs: () => Effect.succeedNone,
      saveVcsRefs: () => Effect.void,
      removeVcsRefs: () => Effect.void,
      clearVcsRefs: () => Effect.void,
      clear: () => Effect.void,
    });
    // Share the test clock so the command's timers and the host's restart run on TestClock.
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        Layer.succeed(Clock.Clock, yield* Clock.Clock),
        Layer.succeed(Scheduler.Scheduler, yield* Scheduler.Scheduler),
      ),
    );
    const initialConfigValueAtom = Atom.make(UPDATE_CONFIG);
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => initialConfigValueAtom,
    });
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const updateStateAtom = serverUpdateStateAtom(TARGET.environmentId);

    yield* Effect.promise((signal) =>
      runAtomCommand(
        registry,
        atoms.updateServer,
        { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
        { reportFailure: false, reportDefect: false, signal },
      ),
    ).pipe(Effect.forkScoped);
    return {
      // The host saw its first call: the update request or a lifecycle subscription.
      started: Deferred.await(started),
      resumeSubscribed: Deferred.await(resumeSubscribed),
      state: () => registry.get(updateStateAtom),
    };
  });

  const UNCOMMITTED_RESUME = {
    status: "failed",
    stage: "resuming",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
    message: "The service launcher resumed without committing the requested server version.",
  };

  it.effect("fails promptly when a server the launcher did not start comes back", () =>
    Effect.gen(function* () {
      const update = yield* launchUpdate({
        accepting: Stream.make(ACCEPTING),
        resumed: after("1 second", ACCEPTING).pipe(Stream.concat(after("1 minute", REPLACEMENT))),
      });
      yield* update.resumeSubscribed;

      yield* TestClock.adjust("1 second");
      expect(update.state()).toMatchObject({ status: "running", stage: "resuming" });
      yield* TestClock.adjust("1 minute");
      expect(update.state()).toEqual(UNCOMMITTED_RESUME);
    }),
  );

  it.effect(
    "waits for this update's outcome when a reconnect lands between the baseline and the request",
    () =>
      Effect.gen(function* () {
        const update = yield* launchUpdate({
          reconnectAfterBaseline: true,
          accepting: Stream.make(ACCEPTING),
          // The process that accepted the update over the new session replays its own ready first.
          resumed: after("1 second", ready("2026-08-01T00:01:00.000Z", "0.0.30")).pipe(
            Stream.concat(
              after(
                "1 minute",
                ready(
                  "2026-08-01T00:05:00.000Z",
                  "0.0.31",
                  committed("update-1", "0.0.30", "0.0.31"),
                ),
              ),
            ),
          ),
        });
        yield* update.resumeSubscribed;

        yield* TestClock.adjust("1 second");
        expect(update.state()).toMatchObject({ status: "running", stage: "resuming" });
        yield* TestClock.adjust("1 minute");
        expect(update.state()).toMatchObject({ status: "idle" });
      }),
  );
});

describe("shared server lifecycle stream", () => {
  it.effect(
    "opens one subscribeServerLifecycle stream per environment for welcome, updateOutcome, and legacyThreadMigration",
    () =>
      Effect.gen(function* () {
        let subscribeCalls = 0;
        const firstEvents = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
        const secondEvents = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
        const firstSubscribed = yield* Deferred.make<void>();
        const secondSubscribed = yield* Deferred.make<void>();
        const firstClient = {
          [WS_METHODS.subscribeServerLifecycle]: () => {
            subscribeCalls += 1;
            return Stream.fromEffect(Deferred.succeed(firstSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(firstEvents)),
            );
          },
        } as unknown as WsRpcProtocolClient;
        const secondClient = {
          [WS_METHODS.subscribeServerLifecycle]: () => {
            subscribeCalls += 1;
            return Stream.fromEffect(Deferred.succeed(secondSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(secondEvents)),
            );
          },
        } as unknown as WsRpcProtocolClient;
        const firstSession = session(firstClient);
        const secondSession = session(secondClient);
        const supervisorSession = yield* SubscriptionRef.make(Option.some(firstSession));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
          }),
          session: supervisorSession,
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environments = EnvironmentRegistry.EnvironmentRegistry.of({
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadServerConfig: () => Effect.succeedNone,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
          ),
        );
        const atoms = createServerEnvironmentAtoms(runtime, {
          initialConfigValueAtom: () => Atom.make(CONFIG),
        });

        const firstWelcome = {
          environment: {} as ServerLifecycleWelcomePayload["environment"],
          cwd: "/first",
          projectName: "first",
        } as ServerLifecycleWelcomePayload;
        const secondWelcome = {
          environment: {} as ServerLifecycleWelcomePayload["environment"],
          cwd: "/second",
          projectName: "second",
        } as ServerLifecycleWelcomePayload;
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

        yield* Effect.scoped(
          Effect.gen(function* () {
            const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
              Effect.sync(() => value.dispose()),
            );
            const target = { environmentId: TARGET.environmentId, input: {} };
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

            const awaitMatch = <A, E>(
              atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
              predicate: (result: AsyncResult.AsyncResult<A, E>) => boolean,
            ) =>
              AtomRegistry.toStream(registry, atom).pipe(
                Stream.filter(predicate),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
              );

            const welcomeReceived = yield* awaitMatch(
              welcomeAtom,
              (result) => AsyncResult.isSuccess(result) && result.value === firstWelcome,
            ).pipe(Effect.forkChild);
            const outcomeReceived = yield* awaitMatch(
              outcomeAtom,
              (result) => AsyncResult.isSuccess(result) && result.value === outcome,
            ).pipe(Effect.forkChild);
            const migrationReceived = yield* awaitMatch(
              migrationAtom,
              (result) => AsyncResult.isSuccess(result) && result.value === migration,
            ).pipe(Effect.forkChild);

            yield* Queue.offer(firstEvents, {
              version: 1,
              sequence: 1,
              type: "welcome",
              payload: firstWelcome,
            });
            expect(AsyncResult.getOrElse(yield* Fiber.join(welcomeReceived), () => null)).toBe(
              firstWelcome,
            );
            const welcomeNotificationsAfterWelcome = welcomeNotifications;

            yield* Queue.offer(firstEvents, {
              version: 1,
              sequence: 2,
              type: "ready",
              payload: {
                at: "2026-08-01T00:00:00.000Z",
                environment: {} as ServerLifecycleWelcomePayload["environment"],
                updateOutcome: outcome,
              },
            });
            yield* Queue.offer(firstEvents, {
              version: 1,
              sequence: 3,
              type: "legacyThreadMigration",
              payload: migration,
            });

            expect(AsyncResult.getOrElse(yield* Fiber.join(outcomeReceived), () => null)).toBe(
              outcome,
            );
            expect(AsyncResult.getOrElse(yield* Fiber.join(migrationReceived), () => null)).toBe(
              migration,
            );
            expect(welcomeNotifications).toBe(welcomeNotificationsAfterWelcome);
            expect(subscribeCalls).toBe(1);

            const cleared = yield* awaitMatch(welcomeAtom, AsyncResult.isInitial).pipe(
              Effect.forkChild,
            );
            yield* SubscriptionRef.set(supervisorSession, Option.some(secondSession));
            yield* Deferred.await(secondSubscribed);
            yield* Fiber.join(cleared);
            expect(subscribeCalls).toBe(2);

            const reconnectedWelcome = yield* awaitMatch(
              welcomeAtom,
              (result) => AsyncResult.isSuccess(result) && result.value === secondWelcome,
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
            expect(AsyncResult.getOrElse(yield* Fiber.join(reconnectedWelcome), () => null)).toBe(
              secondWelcome,
            );
          }),
        );
      }),
  );
});

describe("live host resources", () => {
  it.effect("polls every 15s while mounted and stops immediately on unmount", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            let reads = 0;
            const client = {
              [WS_METHODS.serverGetHostResources]: () =>
                Effect.sync(() => ({
                  sampledAt: reads++,
                  cpuUtilization: 0.25,
                  cpuCount: 8,
                  availableMemoryBytes: 8_000,
                  totalMemoryBytes: 16_000,
                })),
            } as unknown as WsRpcProtocolClient;
            const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: TARGET,
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                phase: "connected",
              }),
              session: yield* SubscriptionRef.make(Option.some(session(client))),
              prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            });
            const environments = EnvironmentRegistry.EnvironmentRegistry.of({
              run: (_id, effect) =>
                Effect.provideService(
                  effect,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              followStream: (_id, stream) =>
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
            } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
            const runtime = Atom.runtime(
              Layer.merge(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
                Layer.succeed(Persistence.EnvironmentCacheStore, {
                  loadServerConfig: () => Effect.succeedNone,
                } as unknown as Persistence.EnvironmentCacheStore["Service"]),
              ),
            );
            const atoms = createServerEnvironmentAtoms(runtime, {
              initialConfigValueAtom: () => Atom.make(CONFIG),
            });
            const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
              Effect.sync(() => value.dispose()),
            );
            const live = atoms.liveHostResources({
              environmentId: TARGET.environmentId,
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
            expect(reads).toBe(2);

            unmount();
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
            expect(reads).toBe(2);
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    }),
  );
});

describe("bot router overview live refreshes", () => {
  it.effect(
    "refreshes the overview when the server pushes a revision without waiting for the safety poll",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const refreshes = yield* Queue.unbounded<number>();
          const secondRead = yield* Deferred.make<void>();
          let overviewCalls = 0;
          const snapshot = {
            enabled: true,
            botThreadId: null,
            routerContextTokens: null,
            routerContextWindowTokens: null,
            totalBypassedEventCount: 0,
            totalEscalatedEventCount: 0,
            inboxItems: [],
            lanes: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
          };
          const client = {
            [WS_METHODS.botRouterGetOverview]: () =>
              Effect.gen(function* () {
                overviewCalls += 1;
                if (overviewCalls === 2) yield* Deferred.succeed(secondRead, undefined);
                return snapshot;
              }),
            [WS_METHODS.botRouterSubscribeRefreshes]: () => Stream.fromQueue(refreshes),
          } as unknown as WsRpcProtocolClient;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected",
            }),
            session: yield* SubscriptionRef.make(Option.some(session(client))),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
          const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
            _id,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const environments = EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            runStream,
            followStream: runStream,
            stateChanges: () => Stream.never,
            retryNow: () => Effect.void,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const runtime = Atom.runtime(
            Layer.merge(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
              Layer.succeed(Persistence.EnvironmentCacheStore, {
                loadServerConfig: () => Effect.succeedNone,
              } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            ),
          );
          const atoms = createServerEnvironmentAtoms(runtime, {
            initialConfigValueAtom: () => Atom.make(CONFIG),
          });
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const overview = atoms.botRouterOverview({
            environmentId: TARGET.environmentId,
            input: {},
          });
          const unmount = registry.mount(overview);
          yield* AtomRegistry.getResult(registry, overview, { suspendOnWaiting: true });
          expect(overviewCalls).toBe(1);

          yield* Effect.yieldNow;
          yield* Queue.offer(refreshes, 1);
          yield* Deferred.await(secondRead);
          yield* AtomRegistry.getResult(registry, overview, { suspendOnWaiting: true });
          expect(overviewCalls).toBe(2);

          unmount();
        }),
      ),
  );
});

describe("MCP gateway and icon query inputs", () => {
  it.effect(
    "preserves mcpGatewayServers and mcpServerIcons triggers alongside the shared lifecycle stream",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let lifecycleCalls = 0;
          let gatewayCalls = 0;
          let iconCalls = 0;
          const client = {
            [WS_METHODS.subscribeServerConfig]: () => Stream.never,
            [WS_METHODS.subscribeServerLifecycle]: () => {
              lifecycleCalls += 1;
              return Stream.never;
            },
            [WS_METHODS.mcpGatewayServers]: () =>
              Effect.sync(() => {
                gatewayCalls += 1;
                return { enabled: true, servers: [] };
              }),
            [WS_METHODS.mcpServerIcons]: () =>
              Effect.sync(() => {
                iconCalls += 1;
                return { icons: {} };
              }),
            [WS_METHODS.mcpGatewaySignInComplete]: () => Effect.succeed({ signedIn: true }),
          } as unknown as WsRpcProtocolClient;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected",
            }),
            session: yield* SubscriptionRef.make(Option.some(session(client))),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
          const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
            _id,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const environments = EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            runStream,
            followStream: runStream,
            stateChanges: () => Stream.never,
            retryNow: () => Effect.void,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const runtime = Atom.runtime(
            Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
              Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
              Layer.succeed(Persistence.EnvironmentCacheStore, {
                loadServerConfig: () => Effect.succeedNone,
              } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            ),
          );
          const baseConfig = {
            ...CONFIG,
            settings: {
              defaultAutoPull: false,
              mcpGatewayEnabled: true,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v1" },
                },
              },
            },
          } as unknown as ServerConfig;
          const configAtom = Atom.make<ServerConfig | null>(baseConfig).pipe(Atom.keepAlive);
          const atoms = createServerEnvironmentAtoms(runtime, {
            initialConfigValueAtom: () => configAtom,
          });
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );

          const gatewayAtom = atoms.mcpGatewayServers({
            environmentId: TARGET.environmentId,
            input: {},
          });
          const iconsAtom = atoms.mcpServerIcons({
            environmentId: TARGET.environmentId,
            input: {},
          });
          const unmounts = [
            registry.mount(atoms.welcome({ environmentId: TARGET.environmentId, input: {} })),
            registry.mount(atoms.updateOutcome({ environmentId: TARGET.environmentId, input: {} })),
            registry.mount(
              atoms.legacyThreadMigration({ environmentId: TARGET.environmentId, input: {} }),
            ),
            registry.mount(gatewayAtom),
            registry.mount(iconsAtom),
          ];
          yield* Effect.addFinalizer(() => Effect.sync(() => unmounts.forEach((u) => u())));

          yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
          yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
          expect(lifecycleCalls).toBe(1);
          expect(gatewayCalls).toBe(1);
          expect(iconCalls).toBe(1);

          // Changing an MCP HTTP server URL refreshes both gateway servers and server icons.
          registry.set(configAtom, {
            ...baseConfig,
            settings: {
              ...baseConfig.settings,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v2" },
                },
              },
            },
          } as unknown as ServerConfig);
          yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
          yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
          expect(gatewayCalls).toBe(2);
          expect(iconCalls).toBe(2);

          // Unrelated settings changes leave mcpGatewayServers and mcpServerIcons untouched.
          registry.set(configAtom, {
            ...baseConfig,
            settings: {
              ...baseConfig.settings,
              defaultAutoPull: true,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: { type: "http", url: "https://mcp.linear.app/v2" },
                },
              },
            },
          } as unknown as ServerConfig);
          yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
          expect(gatewayCalls).toBe(2);
          expect(iconCalls).toBe(2);

          // Bumping mcpGatewayRevision (as sign-in completion / sign-out does) refreshes both queries.
          bumpMcpGatewayRevision(registry, TARGET.environmentId);
          yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
          yield* AtomRegistry.getResult(registry, iconsAtom, { suspendOnWaiting: true });
          expect(gatewayCalls).toBe(3);
          expect(iconCalls).toBe(3);
          expect(lifecycleCalls).toBe(1);
        }),
      ),
  );
});

describe("resource telemetry history", () => {
  it.effect.each([
    ["resourceTelemetryHistory", WS_METHODS.serverGetResourceTelemetryHistory],
    ["processResourceHistory", WS_METHODS.serverGetProcessResourceHistory],
  ] as const)(
    "%s merges recomputed leading partial and trailing incremental buckets, and falls back to full reads when leading buckets are missing",
    ([atomKey, method]) =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        try {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
              const bucket = (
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
              const requests: Array<{
                readonly windowMs: number;
                readonly bucketMs: number;
                readonly sinceTimestamp?: number;
              }> = [];
              const client = {
                [method]: (input: {
                  readonly windowMs: number;
                  readonly bucketMs: number;
                  readonly sinceTimestamp?: number;
                }) =>
                  Effect.sync(() => {
                    requests.push(input);
                    if (requests.length === 1) {
                      return {
                        readAt: DateTime.makeUnsafe(baseMs + 63_000),
                        windowMs: 60_000,
                        bucketMs: 10_000,
                        sampleIntervalMs: 1_000,
                        retainedSampleCount: 7,
                        buckets: [
                          bucket(3_000, 10_000, 99),
                          bucket(10_000, 20_000, 10),
                          bucket(20_000, 30_000, 20),
                          bucket(30_000, 40_000, 30),
                          bucket(40_000, 50_000, 40),
                          bucket(50_000, 60_000, 50),
                          bucket(60_000, 63_000, 60),
                        ],
                        topProcesses: [],
                      };
                    }
                    if (requests.length === 2) {
                      // Rolling 63s -> 68s: server recomputes partial leading [8s, 10s) and trailing [60s, 68s].
                      return {
                        readAt: DateTime.makeUnsafe(baseMs + 68_000),
                        windowMs: 60_000,
                        bucketMs: 10_000,
                        sampleIntervalMs: 1_000,
                        retainedSampleCount: 8,
                        incremental: true,
                        buckets: [bucket(8_000, 10_000, 12), bucket(60_000, 68_000, 65)],
                        topProcesses: [],
                      };
                    }
                    if (requests.length === 3) {
                      // Rolling 68s -> 73s without recomputed leading [13s, 20s) must trigger a full-read fallback.
                      return {
                        readAt: DateTime.makeUnsafe(baseMs + 73_000),
                        windowMs: 60_000,
                        bucketMs: 10_000,
                        sampleIntervalMs: 1_000,
                        retainedSampleCount: 8,
                        incremental: true,
                        buckets: [bucket(60_000, 70_000, 66), bucket(70_000, 73_000, 70)],
                        topProcesses: [],
                      };
                    }
                    // Full fallback read (no sinceTimestamp) returns the exact rolling window.
                    return {
                      readAt: DateTime.makeUnsafe(baseMs + 73_000),
                      windowMs: 60_000,
                      bucketMs: 10_000,
                      sampleIntervalMs: 1_000,
                      retainedSampleCount: 8,
                      buckets: [
                        bucket(13_000, 20_000, 15),
                        bucket(20_000, 30_000, 20),
                        bucket(30_000, 40_000, 30),
                        bucket(40_000, 50_000, 40),
                        bucket(50_000, 60_000, 50),
                        bucket(60_000, 70_000, 66),
                        bucket(70_000, 73_000, 70),
                      ],
                      topProcesses: [],
                    };
                  }),
              } as unknown as WsRpcProtocolClient;
              const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
                target: TARGET,
                state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                  ...AVAILABLE_CONNECTION_STATE,
                  phase: "connected",
                }),
                session: yield* SubscriptionRef.make(Option.some(session(client))),
                prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
                connect: Effect.void,
                disconnect: Effect.void,
                retryNow: Effect.void,
              });
              const environments = EnvironmentRegistry.EnvironmentRegistry.of({
                run: (_id, effect) =>
                  Effect.provideService(
                    effect,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
                followStream: (_id, stream) =>
                  Stream.provideService(
                    stream,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
              } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
              const runtime = Atom.runtime(
                Layer.merge(
                  Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
                  Layer.succeed(Persistence.EnvironmentCacheStore, {
                    loadServerConfig: () => Effect.succeedNone,
                  } as unknown as Persistence.EnvironmentCacheStore["Service"]),
                ),
              );
              const atoms = createServerEnvironmentAtoms(runtime, {
                initialConfigValueAtom: () => Atom.make(CONFIG),
              });
              const registry = yield* Effect.acquireRelease(
                Effect.sync(AtomRegistry.make),
                (value) => Effect.sync(() => value.dispose()),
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
                environmentId: TARGET.environmentId,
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
              const merged = yield* AtomRegistry.getResult(registry, history, {
                suspendOnWaiting: true,
              });
              expect(requests[1]).toEqual({
                windowMs: 60_000,
                bucketMs: 10_000,
                sinceTimestamp: baseMs + 60_000,
              });
              expect(merged.incremental).toBe(false);
              // Old [3s, 10s) (avg 99) is replaced by recomputed [8s, 10s) (avg 12); interior [10s..60s) retained.
              expect(merged.buckets.map((entry) => entry.avgCpuPercent)).toEqual([
                12, 10, 20, 30, 40, 50, 65,
              ]);
              expect(DateTime.toEpochMillis(merged.buckets[0]!.startedAt)).toBe(baseMs + 8_000);

              // Next tick: server omits recomputed leading [13s, 20s) -> client refuses stale [10s, 20s) and falls back to full read.
              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
              const fallback = yield* AtomRegistry.getResult(registry, history, {
                suspendOnWaiting: true,
              });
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
          );
        } finally {
          vi.useRealTimers();
        }
      }),
  );

  it("requests full history after a read with no retained samples so recovered samples backfill", () => {
    const lastBucketStartMs = Date.parse("2026-06-17T12:00:50.000Z");
    const previous = (retainedSampleCount: number) =>
      Option.some({
        windowMs: 60_000,
        bucketMs: 10_000,
        retainedSampleCount,
        buckets: [{ startedAt: DateTime.makeUnsafe(lastBucketStartMs) }],
      });
    expect(diagnosticsHistorySinceTimestamp(previous(0), {})).toBeUndefined();
    expect(diagnosticsHistorySinceTimestamp(previous(3), {})).toBe(lastBucketStartMs);
  });

  it("rejects incremental merge when windowStartMs cuts through a retained bucket without replacement", () => {
    const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
    const bucket = (startOffsetMs: number, endOffsetMs: number, avgCpuPercent: number) => ({
      startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
      endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
      avgCpuPercent,
    });
    const merged = mergeIncrementalDiagnosticsBuckets(
      Option.some({
        windowMs: 30_000,
        bucketMs: 10_000,
        buckets: [bucket(0, 10_000, 10), bucket(10_000, 20_000, 50), bucket(20_000, 30_000, 30)],
      }),
      {
        readAt: DateTime.makeUnsafe(baseMs + 42_000),
        windowMs: 30_000,
        bucketMs: 10_000,
        incremental: true,
        buckets: [
          bucket(20_000, 30_000, 30),
          bucket(30_000, 40_000, 40),
          bucket(40_000, 42_000, 42),
        ],
      },
    );
    expect(merged).toBeNull();
  });
});

describe("usage summary revision deduplication", () => {
  it.effect(
    "passes ifRevision across provisional, plain, and awaitRefresh reads and hydrates cached buckets",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const requests: UsageSummaryInput[] = [];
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
          const baseSource = {
            fingerprint: {
              hostId: "host-1",
              provider: "claude" as const,
              resolvedHomePath: "/home/user/.claude",
              volumeId: "1:1",
            },
            status: "ok" as const,
            scannedFiles: 1,
            skippedFiles: 0,
            malformedRecords: 0,
            distinctSessions: 1,
            message: null,
          };
          const baseSummary: UsageSummary = {
            contractVersion: 6,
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
          const client = {
            [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(baseSummary.pricing),
            [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
              Effect.sync((): UsageSummary => {
                requests.push(input);
                if (input.provisional === true) {
                  return baseSummary;
                }
                if (input.awaitRefresh === true) {
                  return {
                    ...baseSummary,
                    readAt: "2026-08-01T10:00:02.000Z",
                    buckets: [],
                    sources: [baseSource],
                    notModified: true,
                  };
                }
                if (requests.length === 2) {
                  return {
                    ...baseSummary,
                    readAt: "2026-08-01T10:00:01.000Z",
                    buckets: [],
                    notModified: true,
                  };
                }
                if (requests.length === 4) {
                  // Warm refresh with changed usage returns new buckets and new revision.
                  return {
                    ...baseSummary,
                    readAt: "2026-08-01T10:05:00.000Z",
                    buckets: [{ ...bucket, records: 2 }],
                    sources: [baseSource],
                    revision: "rev-2",
                  };
                }
                // Forced fresh scan with unchanged buckets still benefits from ifRevision hydration.
                return {
                  ...baseSummary,
                  readAt: "2026-08-01T10:06:00.000Z",
                  buckets: [],
                  sources: [baseSource],
                  revision: "rev-2",
                  notModified: true,
                };
              }),
          } as unknown as WsRpcProtocolClient;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected",
            }),
            session: yield* SubscriptionRef.make(Option.some(session(client))),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
          const environments = EnvironmentRegistry.EnvironmentRegistry.of({
            run: (_id, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            followStream: (_id, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const runtime = Atom.runtime(
            Layer.merge(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
              Layer.succeed(Persistence.EnvironmentCacheStore, {
                loadServerConfig: () => Effect.succeedNone,
              } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            ),
          );
          const atoms = createServerEnvironmentAtoms(runtime, {
            initialConfigValueAtom: () => Atom.make(CONFIG),
          });
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const queryInput: UsageSummaryInput = {
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-08-01"),
            untilDay: UsageDay.make("2026-08-01"),
          };
          const query = atoms.usageSummary({
            environmentId: TARGET.environmentId,
            input: queryInput,
          });
          const unmount = registry.mount(query);
          const settled = yield* AtomRegistry.getResult(registry, query, {
            suspendOnWaiting: true,
          });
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
          const refreshed = yield* AtomRegistry.getResult(registry, query, {
            suspendOnWaiting: true,
          });
          expect(requests[3]).toEqual({
            ...queryInput,
            maxStaleMs: 60_000,
            ifRevision: "rev-1",
          });
          expect(refreshed.revision).toBe("rev-2");
          expect(refreshed.buckets).toEqual([{ ...bucket, records: 2 }]);

          // Explicit refresh via refreshUsageRates omits maxStaleMs while keeping ifRevision hydration.
          yield* Effect.promise(() =>
            runAtomCommand(registry, atoms.refreshUsageRates, {
              environmentId: TARGET.environmentId,
              input: {},
            }),
          );
          registry.refresh(query);
          const forced = yield* AtomRegistry.getResult(registry, query, {
            suspendOnWaiting: true,
          });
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

  it("hydrateUsageSummary reuses cached buckets only when notModified matches base.revision", () => {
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
    const base: UsageSummary = {
      contractVersion: 6,
      readAt: "2026-08-01T10:00:00.000Z",
      timeZone: "UTC",
      sinceDay: UsageDay.make("2026-08-01"),
      untilDay: UsageDay.make("2026-08-01"),
      buckets: [bucket],
      sources: [],
      pricing: {
        status: "fresh",
        source: "litellm",
        fetchedAt: "2026-08-01T09:00:00.000Z",
        knownModels: 1,
      },
      scanDurationMs: 10,
      revision: "rev-2",
    };

    // Matching revision hydrates cached buckets and strips notModified.
    const matched = hydrateUsageSummary(
      { ...base, buckets: [], revision: "rev-2", notModified: true },
      base,
    );
    expect(matched.buckets).toEqual([bucket]);
    expect(matched.notModified).toBeUndefined();

    // Mismatched revision must NOT attach base's buckets from a different revision.
    const mismatchedReply: UsageSummary = {
      ...base,
      buckets: [],
      revision: "rev-1",
      notModified: true,
    };
    expect(hydrateUsageSummary(mismatchedReply, base)).toBe(mismatchedReply);

    // Null base or missing revision returns the reply unchanged.
    expect(hydrateUsageSummary(mismatchedReply, null)).toBe(mismatchedReply);
    const { revision: _ignoredRevision, ...baseWithoutRevision } = base;
    const missingRevisionReply: UsageSummary = {
      ...baseWithoutRevision,
      buckets: [],
      notModified: true,
    };
    expect(hydrateUsageSummary(missingRevisionReply, baseWithoutRevision)).toBe(
      missingRevisionReply,
    );
  });
});

describe("derived server query triggers", () => {
  it.effect("keeps toolsList and mcpGatewayServers stable across unrelated config updates", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let toolsCalls = 0;
        let gatewayCalls = 0;
        const client = {
          [WS_METHODS.toolsList]: () =>
            Effect.sync(() => {
              toolsCalls += 1;
              return { tools: [], mcpServers: [] };
            }),
          [WS_METHODS.mcpGatewayServers]: () =>
            Effect.sync(() => {
              gatewayCalls += 1;
              return { enabled: false, servers: [] };
            }),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
        const run: Environments["run"] = (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runStream: Environments["runStream"] = (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environments = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          runStream,
          followStream: runStream,
          stateChanges: () => Stream.never,
          retryNow: () => Effect.void,
        } as unknown as Environments);
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadServerConfig: () => Effect.succeedNone,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
          ),
        );
        const baseConfig = {
          ...CONFIG,
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              enabled: true,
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
            },
          ],
          settings: {
            defaultAutoPull: false,
            disabledSkills: [],
            mcpServers: {},
            projectSettingsOverrides: {},
            mcpGatewayEnabled: false,
            secretProviders: [],
          },
        } as unknown as ServerConfig;
        const configAtom = Atom.make<ServerConfig | null>(baseConfig).pipe(Atom.keepAlive);
        const atoms = createServerEnvironmentAtoms(runtime, {
          initialConfigValueAtom: () => configAtom,
        });
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() =>
            AtomRegistry.make({
              scheduleTask: (task) => {
                let cancelled = false;
                queueMicrotask(() => {
                  if (!cancelled) task();
                });
                return () => {
                  cancelled = true;
                };
              },
            }),
          ),
          (value) => Effect.sync(() => value.dispose()),
        );
        const toolsAtom = atoms.toolsList({ environmentId: TARGET.environmentId, input: {} });
        const gatewayAtom = atoms.mcpGatewayServers({
          environmentId: TARGET.environmentId,
          input: {},
        });
        const unmountTools = registry.mount(toolsAtom);
        const unmountGateway = registry.mount(gatewayAtom);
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

        // Unrelated updates (usage limit polls, checkedAt/slashCommands, unrelated settings) must not refetch either query.
        registry.set(configAtom, {
          ...baseConfig,
          usageLimitSources: [{ id: "usage-1" }],
          providers: [
            {
              ...baseConfig.providers[0]!,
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
          settings: { ...baseConfig.settings, defaultAutoPull: true },
        } as unknown as ServerConfig);
        yield* Effect.yieldNow;
        expect(toolsCalls).toBe(1);
        expect(gatewayCalls).toBe(1);

        // A skill toggle refetches only toolsList.
        registry.set(configAtom, {
          ...baseConfig,
          settings: { ...baseConfig.settings, disabledSkills: ["skill-a"] },
        } as unknown as ServerConfig);
        yield* AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true });
        expect(toolsCalls).toBe(2);
        expect(gatewayCalls).toBe(1);

        // Toggling the MCP gateway refetches only mcpGatewayServers.
        registry.set(configAtom, {
          ...baseConfig,
          settings: {
            ...baseConfig.settings,
            disabledSkills: ["skill-a"],
            mcpGatewayEnabled: true,
          },
        } as unknown as ServerConfig);
        yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
        expect(toolsCalls).toBe(2);
        expect(gatewayCalls).toBe(2);

        // Remounting while fresh after the projected trigger atom was disposed must not refetch.
        unmountGateway();
        yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
        const remountGateway = registry.mount(gatewayAtom);
        yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
        expect(gatewayCalls).toBe(2);

        // Changing a relevant field while unmounted stays silent until remount, then refetches once.
        remountGateway();
        yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
        registry.set(configAtom, {
          ...baseConfig,
          settings: {
            ...baseConfig.settings,
            disabledSkills: ["skill-a"],
            mcpGatewayEnabled: false,
          },
        } as unknown as ServerConfig);
        yield* Effect.yieldNow;
        expect(gatewayCalls).toBe(2);

        const remountAfterChange = registry.mount(gatewayAtom);
        yield* Effect.addFinalizer(() => Effect.sync(remountAfterChange));
        yield* AtomRegistry.getResult(registry, gatewayAtom, { suspendOnWaiting: true });
        expect(gatewayCalls).toBe(3);

        // Toggling the Meituan integration refetches toolsList without touching the MCP gateway.
        registry.set(configAtom, {
          ...baseConfig,
          settings: {
            ...baseConfig.settings,
            disabledSkills: ["skill-a"],
            mcpGatewayEnabled: false,
            meituanIntegrationEnabled: true,
          },
        } as unknown as ServerConfig);
        yield* AtomRegistry.getResult(registry, toolsAtom, { suspendOnWaiting: true });
        expect(toolsCalls).toBe(3);
        expect(gatewayCalls).toBe(3);
      }),
    ),
  );
});

describe("resolveSpotlightExclusionControlState", () => {
  const macEnv = EnvironmentId.make("mac-1");
  const otherEnv = EnvironmentId.make("mac-2");

  it("enters error mode when status fails to load so clients show a retry action", () => {
    expect(
      resolveSpotlightExclusionControlState({
        environmentId: macEnv,
        queryData: null,
        queryError: "The environment request failed.",
        queryToken: 0,
        confirmed: null,
        saving: false,
        canWrite: true,
      }),
    ).toEqual({ mode: "error", error: "The environment request failed." });
  });

  it("holds a confirmed write without flicker until the query token advances or environment changes", () => {
    const stale = {
      available: true,
      directory: "/Users/example/.t3",
      excluded: false,
      excludedByParent: null,
    };
    const confirmedStatus = { ...stale, excluded: true };
    const confirmed = { environmentId: macEnv, baseToken: 100, status: confirmedStatus };

    expect(
      resolveSpotlightExclusionControlState({
        environmentId: macEnv,
        queryData: stale,
        queryError: null,
        queryToken: 100,
        confirmed,
        saving: false,
        canWrite: true,
      }),
    ).toEqual({ mode: "ready", status: confirmedStatus, checked: true, disabled: false });

    const refreshedStatus = { ...stale, excluded: false };
    expect(
      resolveSpotlightExclusionControlState({
        environmentId: macEnv,
        queryData: refreshedStatus,
        queryError: null,
        queryToken: 135,
        confirmed,
        saving: false,
        canWrite: true,
      }),
    ).toEqual({ mode: "ready", status: refreshedStatus, checked: false, disabled: false });

    expect(
      resolveSpotlightExclusionControlState({
        environmentId: otherEnv,
        queryData: stale,
        queryError: null,
        queryToken: 100,
        confirmed,
        saving: false,
        canWrite: true,
      }),
    ).toEqual({ mode: "ready", status: stale, checked: false, disabled: false });
  });

  it("reports inherited parent exclusion and unavailable hosts as disabled", () => {
    expect(
      resolveSpotlightExclusionControlState({
        environmentId: macEnv,
        queryData: {
          available: true,
          directory: "/Users/example/.t3",
          excluded: false,
          excludedByParent: "/Users/example",
        },
        queryError: null,
        queryToken: 1,
        confirmed: null,
        saving: false,
        canWrite: true,
      }),
    ).toMatchObject({ mode: "inherited", checked: true, disabled: true });

    expect(
      resolveSpotlightExclusionControlState({
        environmentId: macEnv,
        queryData: {
          available: false,
          directory: "/Users/example/.t3",
          excluded: false,
          excludedByParent: null,
        },
        queryError: null,
        queryToken: 1,
        confirmed: null,
        saving: false,
        canWrite: true,
      }),
    ).toMatchObject({ mode: "unavailable", checked: false, disabled: true });
  });
});
