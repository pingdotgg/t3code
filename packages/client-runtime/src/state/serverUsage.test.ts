import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  UsageDay,
  UsageReadError,
  USAGE_CONTRACT_VERSION,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
  ServerSettings,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { runAtomCommand } from "./runtime.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("usage-environment"),
  label: "Usage environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INPUT: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-04"),
  timeZone: "UTC",
};

const CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  environment: { serverVersion: "0.0.1", capabilities: {} },
  providers: [] as ServerConfig["providers"],
} as ServerConfig;

const PRICING = { status: "unavailable" as const, source: "test", fetchedAt: null, knownModels: 0 };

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

const sameServerSettings = Schema.toEquivalence(ServerSettings);

const makeHarness = Effect.fn("ServerUsageTest.makeHarness")(function* (
  beforeRead: (
    request: number,
    input: UsageSummaryInput,
  ) => Effect.Effect<void, UsageReadError> = () => Effect.void,
  sources: (input: UsageSummaryInput) => readonly UsageSource[] = () => [],
  queryStore: typeof EnvironmentQueryStore.Service = null,
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  let settings = DEFAULT_SERVER_SETTINGS;
  let requests = 0;
  const inputs: UsageSummaryInput[] = [];
  const client = {
    [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(PRICING),
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
        Stream.fromQueue(events),
      ),
    [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
      Effect.gen(function* () {
        requests += 1;
        inputs.push(input);
        const price = settings.usagePriceOverrides["custom-model"]?.inputCostPerMillionTokens ?? 0;
        yield* beforeRead(requests, input);
        return {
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
          sources: sources(input),
          pricing: PRICING,
          scanDurationMs: 0,
        } satisfies UsageSummary;
      }),
  } as unknown as WsRpcProtocolClient;
  const makeSession = (config: ServerConfig): RpcSession => ({
    client,
    initialConfig: Effect.succeed(config),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  });
  const sessionRef = yield* SubscriptionRef.make(Option.some(makeSession(CONFIG)));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: sessionRef,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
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
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(Persistence.EnvironmentCacheStore, cache),
      Layer.succeed(EnvironmentQueryStore, queryStore),
    ),
  );
  const initialConfigValueAtom = Atom.make(CONFIG);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigValueAtom,
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const updateSettings = Effect.fn("ServerUsageTest.updateSettings")(function* (
    next: ServerSettings,
  ) {
    settings = next;
    yield* Queue.offer(events, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings },
    });
    // An equal settings document keeps the previous object, so match on content.
    yield* AtomRegistry.toStream(registry, atoms.settingsValueAtom(TARGET.environmentId)).pipe(
      Stream.filter((current) => current !== null && sameServerSettings(current, next)),
      Stream.runHead,
    );
  });
  return {
    registry,
    atoms,
    requests: () => requests,
    inputs: () => inputs,
    replaceSession: (config: ServerConfig) =>
      SubscriptionRef.set(sessionRef, Option.some(makeSession(config))),
    updateSettings,
    summary: (input = INPUT) => atoms.usageSummary({ environmentId: TARGET.environmentId, input }),
  };
});

function settledSummary<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && !result.waiting
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeRefreshingHarness = Effect.fn("ServerUsageTest.makeRefreshingHarness")(function* (
  followUp: Effect.Effect<void, UsageReadError>,
) {
  const followUpStarted = yield* Deferred.make<void>();
  const harness = yield* makeHarness(
    (_request, input) =>
      input.awaitRefresh === true
        ? Deferred.succeed(followUpStarted, undefined).pipe(Effect.andThen(followUp))
        : Effect.void,
    // The saved answer differs from the plain one, so a test can tell which was kept.
    (input) => [
      {
        ...cursorSource(input.awaitRefresh !== true),
        ...(input.provisional === true ? { scannedFiles: 0 } : {}),
      },
    ],
  );
  return { ...harness, followUpStarted };
});

function waitForCost<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
  cost: number,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(
      (result) =>
        AsyncResult.isSuccess(result) &&
        !result.waiting &&
        result.value.buckets[0]?.costUsd === cost,
    ),
    Stream.runHead,
  );
}

it.effect("rejects a bounded-day query before calling usage on a legacy session", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    const boundedInput: UsageSummaryInput = {
      ...INPUT,
      resolution: "boundedDay",
      sinceTime: "2026-09-01T13:00:00Z",
      untilTime: "2026-09-04T06:00:00Z",
    };
    const query = harness.summary(boundedInput);
    const result = yield* AtomRegistry.toStream(harness.registry, query).pipe(
      Stream.filter((result) => !result.waiting && result._tag !== "Initial"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    expect(result._tag).toBe("Failure");
    expect(harness.inputs()).toEqual([]);

    // Reconnecting a mounted bounded-day query from a supporting session to a legacy session
    // must also fail without sending a bounded-day RPC to the legacy session.
    const unmount = harness.registry.mount(query);
    yield* harness.replaceSession({ ...CONFIG, usageBoundedDay: true });
    const supported = yield* settledSummary(harness.registry, query);
    expect(supported.sinceDay).toBe(INPUT.sinceDay);
    const callsBeforeDowngrade = harness.inputs().length;
    expect(callsBeforeDowngrade).toBeGreaterThan(0);

    yield* harness.replaceSession(CONFIG);
    const downgraded = yield* AtomRegistry.toStream(harness.registry, query).pipe(
      Stream.filter((next) => !next.waiting && next._tag === "Failure"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    expect(downgraded._tag).toBe("Failure");
    expect(harness.inputs().length).toBe(callsBeforeDowngrade);
    unmount();
  }),
);

it.effect("restarts a pending usage read after a price change", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const harness = yield* makeHarness((request) =>
      request === 1
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          )
        : Effect.void,
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    yield* Deferred.await(started);
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForCost(harness.registry, summary, 5);
    yield* Deferred.await(interrupted);
    expect(harness.requests()).toBe(2);
    unmount();
  }),
);

it.effect("keeps the cached usage summary when the awaited refresh fails", () =>
  Effect.gen(function* () {
    const harness = yield* makeRefreshingHarness(
      Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" })),
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    expect((yield* settledSummary(harness.registry, summary)).sources).toEqual([
      cursorSource(true),
    ]);
    expect(AsyncResult.isSuccess(harness.registry.get(summary))).toBe(true);
    // The saved answer is followed by a plain read before the one that waits for Cursor.
    expect(
      harness.inputs().map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
    ).toEqual([
      { provisional: true, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: true },
    ]);
    // With figures on screen, a refresh reads them exactly instead of asking for saved ones.
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForCost(harness.registry, summary, 5);
    expect(harness.inputs()[3]?.provisional).toBeUndefined();
    unmount();
  }),
);

it.effect(
  "persists settled daily usage summaries, skips provisional RPC when cached, and skips hourly persistence",
  () =>
    Effect.gen(function* () {
      const saved = new Map<string, string>();
      const store: NonNullable<typeof EnvironmentQueryStore.Service> = {
        load: (_environmentId, key) => Effect.succeed(Option.fromUndefinedOr(saved.get(key))),
        save: (_environmentId, key, payload) =>
          Effect.sync(() => {
            saved.set(key, payload);
          }),
      };

      const first = yield* makeHarness(
        () => Effect.void,
        () => [],
        store,
      );
      const firstSummary = first.summary();
      const unmountFirst = first.registry.mount(firstSummary);
      yield* settledSummary(first.registry, firstSummary);
      yield* Effect.yieldNow;
      expect(saved.size).toBe(1);
      unmountFirst();

      // A fresh client registry emits the persisted summary immediately and skips provisional RPC.
      const liveStarted = yield* Deferred.make<void>();
      const releaseLive = yield* Deferred.make<void>();
      const second = yield* makeHarness(
        () =>
          Deferred.succeed(liveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLive)),
          ),
        () => [],
        store,
      );
      const secondSummary = second.summary();
      const unmountSecond = second.registry.mount(secondSummary);
      const cached = yield* AtomRegistry.toStream(second.registry, secondSummary).pipe(
        Stream.filterMap((result) =>
          AsyncResult.isSuccess(result) ? Result.succeed(result.value) : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(cached.sinceDay).toBe(INPUT.sinceDay);
      yield* Deferred.await(liveStarted);
      expect(
        second.inputs().map(({ provisional, maxStaleMs }) => ({ provisional, maxStaleMs })),
      ).toEqual([{ provisional: undefined, maxStaleMs: 60_000 }]);
      yield* Deferred.succeed(releaseLive, undefined);
      yield* settledSummary(second.registry, secondSummary);

      // Explicit refresh via refreshUsageRates forces the next read to omit maxStaleMs.
      yield* Effect.promise(() =>
        runAtomCommand(second.registry, second.atoms.refreshUsageRates, {
          environmentId: TARGET.environmentId,
          input: {},
        }),
      );
      second.registry.refresh(secondSummary);
      yield* AtomRegistry.toStream(second.registry, secondSummary).pipe(
        Stream.filter(
          (result) =>
            AsyncResult.isSuccess(result) && !result.waiting && second.inputs().length >= 2,
        ),
        Stream.runHead,
      );
      expect(second.inputs()[1]?.maxStaleMs).toBeUndefined();
      unmountSecond();

      // Hourly windows are not persisted to EnvironmentQueryStore.
      const savedBeforeHourly = saved.size;
      const hourlySummary = second.summary({
        ...INPUT,
        resolution: "hour",
        sinceTime: "2026-09-03T12:00:00.000Z",
        untilTime: "2026-09-04T12:00:00.000Z",
      });
      const unmountHourly = second.registry.mount(hourlySummary);
      yield* settledSummary(second.registry, hourlySummary);
      yield* Effect.yieldNow;
      expect(saved.size).toBe(savedBeforeHourly);
      unmountHourly();

      // Forced refresh disables maxStaleMs on both the initial read and any refreshing follow-up.
      const forcedHarness = yield* makeRefreshingHarness(Effect.void);
      const forcedSummary = forcedHarness.summary({ ...INPUT, maxStaleMs: 30_000 });
      const unmountForced = forcedHarness.registry.mount(forcedSummary);
      yield* settledSummary(forcedHarness.registry, forcedSummary);
      const countBeforeForced = forcedHarness.inputs().length;
      yield* Effect.promise(() =>
        runAtomCommand(forcedHarness.registry, forcedHarness.atoms.refreshUsageRates, {
          environmentId: TARGET.environmentId,
          input: {},
        }),
      );
      forcedHarness.registry.refresh(forcedSummary);
      yield* AtomRegistry.toStream(forcedHarness.registry, forcedSummary).pipe(
        Stream.filter(
          (result) =>
            AsyncResult.isSuccess(result) &&
            !result.waiting &&
            forcedHarness.inputs().length >= countBeforeForced + 2,
        ),
        Stream.runHead,
      );
      const forcedCalls = forcedHarness.inputs().slice(countBeforeForced);
      expect(
        forcedCalls.map(({ awaitRefresh, maxStaleMs }) => ({ awaitRefresh, maxStaleMs })),
      ).toEqual([
        { awaitRefresh: undefined, maxStaleMs: undefined },
        { awaitRefresh: true, maxStaleMs: undefined },
      ]);
      unmountForced();
    }),
);
