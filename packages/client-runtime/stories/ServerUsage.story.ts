import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
  WS_METHODS,
  type EnvironmentId,
  type UsageSource,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { createServerEnvironmentAtoms } from "../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import type { FakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeUsageSummary = Schema.encodeSync(UsageSummary);
const encodeUsagePricing = Schema.encodeSync(UsagePricing);
const encodeUsageReadError = Schema.encodeSync(UsageReadError);
const decodeUsageSummaryInput = Schema.decodeUnknownSync(UsageSummaryInput);
const sameServerSettings = Schema.toEquivalence(ServerSettings);

const makeServerAtoms = Effect.fn("ServerUsageStory.makeServerAtoms")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  const atomRuntime = Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    ),
  );
  const sessions = createEnvironmentSessionAtoms(atomRuntime);
  const atoms = createServerEnvironmentAtoms(atomRuntime, {
    initialConfigValueAtom: sessions.initialConfigValueAtom,
  });
  return { atoms };
});

const awaitLiveConfig = Effect.fn("ServerUsageStory.awaitLiveConfig")(function* (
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
    (config) => config !== null,
  );
});

const pushSettings = Effect.fn("ServerUsageStory.pushSettings")(function* (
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

describe("Spec: Server Usage Summary", () => {
  it.effect(
    "handles usage summary ifRevision dedup, price-override RPC interruption, failed awaitRefresh fallback, daily persistence across restart, hourly opt-out, and forced refresh",
    () => {
      const host = Story.Host.define("env-usage-lifecycle", {
        label: "Usage Host",
        httpBaseUrl: "https://usage.example.test",
      });
      const story = Story.make({ name: "usage-summary-full-lifecycle", hosts: [host] });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "session 1: ifRevision dedup, price-change interruption, failed awaitRefresh fallback, and daily persistence",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* Story.atomRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              const pricing: UsagePricing = {
                status: "fresh",
                source: "litellm",
                fetchedAt: "2026-08-01T09:00:00.000Z",
                knownModels: 1,
              };
              h.setRpcHandler(WS_METHODS.serverRefreshUsageRates, ({ socket, request }) =>
                Effect.sync(() => {
                  socket.sendExitSuccess(request.id, encodeUsagePricing(pricing));
                }),
              );

              // 1. ifRevision + notModified hydration across provisional, plain, awaitRefresh, warm, and forced reads.
              const revInput: UsageSummaryInput = {
                timeZone: "UTC",
                sinceDay: UsageDay.make("2026-08-01"),
                untilDay: UsageDay.make("2026-08-01"),
              };
              const baseSource = cursorSource(false);
              const baseSummary = makeUsageSummary(revInput, 0.01, {
                readAt: "2026-08-01T10:00:00.000Z",
                sources: [cursorSource(true)],
                pricing,
                scanDurationMs: 12,
                revision: "rev-1",
              });
              const baseBucket = baseSummary.buckets[0]!;
              const revRequests: Array<UsageSummaryInput> = [];

              h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                Effect.sync(() => {
                  const input = decodeUsageSummaryInput(request.payload);
                  revRequests.push(input);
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
                  } else if (revRequests.length === 2) {
                    reply = {
                      ...baseSummary,
                      readAt: "2026-08-01T10:00:01.000Z",
                      buckets: [],
                      notModified: true,
                    };
                  } else if (revRequests.length === 4) {
                    reply = {
                      ...baseSummary,
                      readAt: "2026-08-01T10:05:00.000Z",
                      buckets: [{ ...baseBucket, records: 2 }],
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

              const revQuery = atoms.usageSummary({
                environmentId: host.environmentId,
                input: revInput,
              });
              const unmountRev = registry.mount(revQuery);
              const settled = yield* Story.awaitAtomSuccess(registry, revQuery);
              expect(revRequests).toEqual([
                { ...revInput, provisional: true },
                { ...revInput, maxStaleMs: 60_000, ifRevision: "rev-1" },
                { ...revInput, awaitRefresh: true, maxStaleMs: 60_000, ifRevision: "rev-1" },
              ]);
              expect(settled.revision).toBe("rev-1");
              expect(settled.notModified).toBeUndefined();
              expect(settled.buckets).toEqual([baseBucket]);
              expect(settled.sources[0]?.refreshing).toBeUndefined();

              registry.refresh(revQuery);
              const refreshed = yield* Story.awaitAtomSuccess(
                registry,
                revQuery,
                () => revRequests.length >= 4,
              );
              expect(revRequests[3]).toEqual({
                ...revInput,
                maxStaleMs: 60_000,
                ifRevision: "rev-1",
              });
              expect(refreshed.revision).toBe("rev-2");
              expect(refreshed.buckets).toEqual([{ ...baseBucket, records: 2 }]);

              yield* atoms.refreshUsageRates.run(registry, {
                environmentId: host.environmentId,
                input: {},
              });
              registry.refresh(revQuery);
              const forced = yield* Story.awaitAtomSuccess(
                registry,
                revQuery,
                () => revRequests.length >= 5,
              );
              expect(revRequests[4]).toEqual({ ...revInput, ifRevision: "rev-2" });
              expect(forced.revision).toBe("rev-2");
              expect(forced.notModified).toBeUndefined();
              expect(forced.buckets).toEqual([{ ...baseBucket, records: 2 }]);
              unmountRev();

              // 2. Price-override settingsUpdated interrupts pending usage RPC over the wire.
              const started = yield* Deferred.make<void>();
              const interruptedObserved = yield* Deferred.make<void>();
              let interruptRequests = 0;
              h.setRpcHandler(
                WS_METHODS.serverGetUsageSummary,
                ({ socket, request, interrupted }) =>
                  Effect.gen(function* () {
                    interruptRequests += 1;
                    const input = decodeUsageSummaryInput(request.payload);
                    if (interruptRequests === 1) {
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

              const interruptQuery = atoms.usageSummary({
                environmentId: host.environmentId,
                input: {
                  ...USAGE_INPUT,
                  untilDay: UsageDay.make("2026-09-02"),
                },
              });
              const unmountInterrupt = registry.mount(interruptQuery);
              yield* Deferred.await(started);
              yield* pushSettings(h, registry, atoms, host.environmentId, {
                ...DEFAULT_SERVER_SETTINGS,
                usagePriceOverrides: {
                  "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
                },
              });
              yield* Story.awaitAtomSuccess(
                registry,
                interruptQuery,
                (v) => v.buckets[0]?.costUsd === 5,
              );
              yield* Deferred.await(interruptedObserved);
              expect(interruptRequests).toBe(2);
              unmountInterrupt();

              // 3. Failed awaitRefresh (UsageReadError) preserves cached summary and skips provisional on price refresh.
              const failInputs: Array<UsageSummaryInput> = [];
              h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                Effect.sync(() => {
                  const input = decodeUsageSummaryInput(request.payload);
                  failInputs.push(input);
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

              const failQuery = atoms.usageSummary({
                environmentId: host.environmentId,
                input: {
                  ...USAGE_INPUT,
                  untilDay: UsageDay.make("2026-09-03"),
                },
              });
              const unmountFail = registry.mount(failQuery);
              expect((yield* Story.awaitAtomSuccess(registry, failQuery)).sources).toEqual([
                cursorSource(true),
              ]);
              expect(AsyncResult.isSuccess(registry.get(failQuery))).toBe(true);
              expect(
                failInputs.map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
              ).toEqual([
                { provisional: true, awaitRefresh: undefined },
                { provisional: undefined, awaitRefresh: undefined },
                { provisional: undefined, awaitRefresh: true },
              ]);

              yield* pushSettings(h, registry, atoms, host.environmentId, {
                ...DEFAULT_SERVER_SETTINGS,
                usagePriceOverrides: {
                  "custom-model": { inputCostPerMillionTokens: 8, outputCostPerMillionTokens: 16 },
                },
              });
              yield* Story.awaitAtomSuccess(
                registry,
                failQuery,
                (v) => v.buckets[0]?.costUsd === 8,
              );
              expect(failInputs[3]?.provisional).toBeUndefined();
              unmountFail();

              // 4a. Persist settled daily summary for USAGE_INPUT before restarting client.
              const cacheBeforePersist = state.storage.queryCache.size;
              h.setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                Effect.sync(() => {
                  const input = decodeUsageSummaryInput(request.payload);
                  socket.sendExitSuccess(
                    request.id,
                    encodeUsageSummary(makeUsageSummary(input, 0)),
                  );
                }),
              );
              const persistedQuery = atoms.usageSummary({
                environmentId: host.environmentId,
                input: USAGE_INPUT,
              });
              const unmountPersisted = registry.mount(persistedQuery);
              yield* Story.awaitAtomSuccess(registry, persistedQuery);
              yield* Effect.yieldNow;
              expect(state.storage.queryCache.size).toBe(cacheBeforePersist + 1);
              unmountPersisted();
            }),
        ),
        Story.Client.restart(),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "session 2: hydrate persisted daily summary, skip provisional, verify hourly opt-out and forced refresh",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(host);
              const secondClientInputs: Array<UsageSummaryInput> = [];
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
                    encodeUsageSummary(makeUsageSummary(input, 0, { sources })),
                  );
                }),
              );

              const { atoms } = yield* makeServerAtoms(state);
              const registry = yield* Story.atomRegistry();
              yield* awaitLiveConfig(registry, atoms, host.environmentId);

              const secondSummary = atoms.usageSummary({
                environmentId: host.environmentId,
                input: USAGE_INPUT,
              });
              const unmountSecond = registry.mount(secondSummary);
              const cached = yield* Story.awaitAtom(registry, secondSummary, AsyncResult.isSuccess);
              expect(AsyncResult.getOrThrow(cached).sinceDay).toBe(USAGE_INPUT.sinceDay);

              yield* Deferred.await(liveStarted);
              expect(
                secondClientInputs.map(({ provisional, maxStaleMs }) => ({
                  provisional,
                  maxStaleMs,
                })),
              ).toEqual([{ provisional: undefined, maxStaleMs: 60_000 }]);

              yield* Deferred.succeed(releaseLive, undefined);
              yield* Story.awaitAtomSuccess(registry, secondSummary);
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
              yield* Story.awaitAtomSuccess(registry, hourlySummary);
              yield* Effect.yieldNow;
              expect(state.storage.queryCache.size).toBe(savedBeforeHourly);
              unmountHourly();

              // Forced refresh clears maxStaleMs on both the initial read and awaitRefresh follow-up.
              includeRefreshingSource = true;
              const forcedSummary = atoms.usageSummary({
                environmentId: host.environmentId,
                input: { ...USAGE_INPUT, maxStaleMs: 30_000 },
              });
              const unmountForced = registry.mount(forcedSummary);
              yield* Story.awaitAtomSuccess(registry, forcedSummary);
              const countBeforeForced = secondClientInputs.length;

              yield* atoms.refreshUsageRates.run(registry, {
                environmentId: host.environmentId,
                input: {},
              });
              registry.refresh(forcedSummary);
              yield* Story.awaitAtomSuccess(
                registry,
                forcedSummary,
                () => secondClientInputs.length >= countBeforeForced + 2,
              );
              expect(
                secondClientInputs
                  .slice(countBeforeForced)
                  .map(({ awaitRefresh, maxStaleMs }) => ({ awaitRefresh, maxStaleMs })),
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
