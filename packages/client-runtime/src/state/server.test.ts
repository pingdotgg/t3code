import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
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
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  createServerEnvironmentAtoms,
  diagnosticsHistorySinceTimestamp,
  hydrateUsageSummary,
  isLegacyUpdateHandoffLoss,
  matchesServerUpdateReadyEvent,
  mergeIncrementalDiagnosticsBuckets,
  nudgeReconnectDuringUpdateRestart,
  resolveServerUpdateProgressResult,
  serverUpdateStateAtom,
  splitMoreInfoLink,
  type ThreadListSettings,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
} from "./server.ts";
import {
  recordFetchedWorkspaceSnapshot,
  resolveServerConfigValue,
  withFetchedWorkspaceSnapshots,
} from "./environmentServers.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import type { ServerConfigProjection } from "./serverConfigProjection.ts";
import { createWrappedViewAtom } from "./wrapped.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const registryOf = (
  entries: SubscriptionRef.SubscriptionRef<ReadonlyMap<EnvironmentId, unknown>>,
) =>
  Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
    entries,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
const cacheOf = (cache: Partial<Persistence.EnvironmentCacheStore["Service"]>) =>
  Layer.succeed(
    Persistence.EnvironmentCacheStore,
    cache as Persistence.EnvironmentCacheStore["Service"],
  );

it.effect("hides tagged threads from the first read, before an environment's config loads", () =>
  Effect.gen(function* () {
    const settings = (hiddenThreadTags: ReadonlyArray<string>) => ({
      hideTaggedThreads: true,
      hiddenThreadTags,
      threadGroupsEnabled: true,
      snoozePresets: [],
    });
    const projection = yield* SubscriptionRef.make(Option.none<ServerConfigProjection>());
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentServers.EnvironmentServers, {
          projection: () => SubscriptionRef.changes(projection),
          workspaceSnapshots: () => Stream.empty,
        } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
        registryOf(yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(new Map())),
        cacheOf({}),
      ),
    );
    const startup = Atom.make(
      new Map<EnvironmentId, ThreadListSettings>([[ENVIRONMENT_ID, settings([" private"])]]),
    );
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(null),
      startupListSettingsAtom: startup,
    });
    const openList = Effect.fn("openList")(function* () {
      const registry = AtomRegistry.make();
      const seen = yield* Queue.unbounded<ReadonlyArray<string> | null>();
      registry.subscribe(
        atoms.hiddenThreadTagsAtom(ENVIRONMENT_ID),
        (tags) => Queue.offerUnsafe(seen, tags),
        { immediate: true },
      );
      return { registry, seen };
    });
    const readConfig = (hiddenTags: ReadonlyArray<string>, source: "cache" | "live") => {
      const config = { ...CONFIG, settings: settings(hiddenTags) } as unknown as ServerConfig;
      return SubscriptionRef.set(
        projection,
        Option.some({ config, latestEvent: snapshotEvent(config), source }),
      );
    };
    const { registry, seen } = yield* openList();
    // A host without these settings, as the web app is, would show the threads until the config.
    expect(registry.get(atoms.threadGroupsEnabledAtom(ENVIRONMENT_ID))).toBe(true);
    expect(registry.get(atoms.hiddenThreadTagsAtom(EnvironmentId.make("unknown")))).toBeNull();

    yield* readConfig(["secret"], "live");
    expect(yield* Queue.takeN(seen, 2)).toEqual([["private"], ["secret"]]);
    registry.dispose();

    // The list opens again offline: it starts from the last filter, not from the launch's.
    yield* SubscriptionRef.set(projection, Option.none());
    const reopened = yield* openList();
    expect(yield* Queue.take(reopened.seen)).toEqual(["secret"]);
    // A cached config is newer than what the launch knew, so that one counts as well.
    yield* readConfig(["secret", "work"], "cache");
    expect(yield* Queue.take(reopened.seen)).toEqual(["secret", "work"]);
    reopened.registry.dispose();
  }),
);

it.effect("does not save the config of an environment that was removed", () =>
  Effect.gen(function* () {
    const provider = {
      instanceId: ProviderInstanceId.make("codex"),
      catalogDigest: "catalog-1",
    } as ServerConfig["providers"][number];
    const cached = { ...CONFIG, providers: [provider] } as ServerConfig;
    for (const removed of [false, true]) {
      const saved: Array<ServerConfig> = [];
      const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
        new Map([[ENVIRONMENT_ID, {}]]),
      );
      const scope = yield* Scope.make();
      const state = yield* EnvironmentServers.makeEnvironmentServerConfigState(
        {},
        // A change that is not saved yet when the state closes.
        Stream.make([
          { instanceId: provider.instanceId, digest: "catalog-1", slashCommands: [], skills: [] },
        ]),
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
          target: { environmentId: ENVIRONMENT_ID },
          session: yield* SubscriptionRef.make(Option.none()),
        } as never),
        Effect.provide(
          Layer.mergeAll(
            registryOf(entries),
            cacheOf({
              loadServerConfig: () => Effect.succeedSome(cached),
              saveServerConfig: (_environmentId, config) => Effect.sync(() => saved.push(config)),
            }),
          ),
        ),
        Scope.provide(scope),
      );
      yield* SubscriptionRef.changes(state).pipe(
        Stream.filter((current) =>
          Option.exists(current, ({ config }) => config.providers[0] !== provider),
        ),
        Stream.runHead,
      );
      if (removed) yield* SubscriptionRef.set(entries, new Map());
      yield* Scope.close(scope, Exit.void);
      expect(saved).toHaveLength(removed ? 0 : 1);
    }
  }),
);

it.effect("reads the saved skill names once, and never over the names of a newer scan", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const mentions = (...names: ReadonlyArray<string>) => [
      {
        instanceId,
        checkedAt: "2026-07-29T12:00:00.000Z",
        skills: names.map((name) => ({ name })),
      },
    ];
    const reads = yield* Queue.unbounded<Deferred.Deferred<Option.Option<string>>>();
    const saves: Array<string> = [];
    const layer = EnvironmentServers.layer({}).pipe(
      Layer.provide(
        Layer.mergeAll(
          registryOf(
            yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
              new Map([[ENVIRONMENT_ID, {}]]),
            ),
          ),
          cacheOf({}),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const servers = yield* EnvironmentServers.EnvironmentServers;
      const readNames = servers.skillMentions(ENVIRONMENT_ID).pipe(
        Stream.runHead,
        Effect.map((held) => Option.getOrThrow(held)[0]?.skills.map(({ name }) => name)),
      );
      // The thread that shows the names closes while storage is slow.
      const closed = yield* Effect.forkChild(readNames, { startImmediately: true });
      const first = yield* Queue.take(reads);
      yield* Fiber.interrupt(closed).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;

      const scan = { cwd: "/repo", checkedAt: "2026-07-30T12:00:00.000Z", slashCommands: [] };
      const refreshed = yield* servers
        .recordProviderRefresh(ENVIRONMENT_ID, {
          instanceId,
          cwd: "/repo",
          fresh: true,
          providers: [
            {
              instanceId,
              workspaceSnapshots: [
                {
                  ...scan,
                  skills: [{ name: "new", path: "/skills/new", enabled: true, scope: "user" }],
                },
              ],
            } as unknown as ServerConfig["providers"][number],
          ],
          startedProvider: undefined,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      const saved = Option.some(JSON.stringify(mentions("old")));
      // A second read, if there is one, answers before the first.
      for (const read of yield* Queue.clear(reads)) yield* Deferred.succeed(read, saved);
      const open = yield* Effect.forkChild(readNames, { startImmediately: true });
      yield* Deferred.succeed(first, saved);
      yield* Fiber.join(refreshed);
      yield* Fiber.join(open);
      yield* Effect.yieldNow;
      expect(yield* readNames).toEqual(["new"]);
      expect(yield* Queue.size(reads)).toBe(0);
      expect(saves).toHaveLength(1);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(EnvironmentQueryStore, {
        load: () =>
          Deferred.make<Option.Option<string>>().pipe(
            Effect.tap((read) => Queue.offer(reads, read)),
            Effect.flatMap(Deferred.await),
          ),
        save: (_environmentId, _key, payload) => Effect.sync(() => saves.push(payload)),
      }),
    );
  }),
);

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

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(ENVIRONMENT_ID);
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

describe("server state projection", () => {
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

  it("splits a trailing T3 docs More info link and rejects other or unsafe URLs", () => {
    const url =
      "https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#update-refused-old-service-launcher";
    expect(splitMoreInfoLink(`Server update failed: Restart first. More info: ${url}`)).toEqual({
      text: "Server update failed: Restart first.",
      moreInfoUrl: url,
    });
    expect(splitMoreInfoLink("Server update failed: Disk full.")).toEqual({
      text: "Server update failed: Disk full.",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: javascript:alert(1)")).toEqual({
      text: "Failed. More info: javascript:alert(1)",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: https://example.com/phish")).toEqual({
      text: "Failed. More info: https://example.com/phish",
      moreInfoUrl: null,
    });
    expect(
      splitMoreInfoLink(
        "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      ),
    ).toEqual({
      text: "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      moreInfoUrl: null,
    });
  });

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
});

describe("resource telemetry history", () => {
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

describe("wrappedHistory legacy migration completeness", () => {
  const baseHistory = (overrides: Partial<WrappedHistory> = {}): WrappedHistory => ({
    threads: ["thread:1"],
    models: [{ name: "GPT-5.4", family: "codex" }],
    prompts: [
      {
        t: 0,
        at: Date.parse("2026-06-01T12:00:00.000Z"),
        f: "codex",
        m: 0,
      },
    ],
    settled: [],
    turns: [],
    tasks: [],
    spend: {
      since: 0,
      items: [],
      byDay: [],
      byQuarterHour: [],
    },
    namesRetired: 1,
    countsPaths: 1,
    marksServerReplies: 1,
    ...overrides,
  });

  const makeWrappedHarness = (input: {
    readonly saved?: WrappedHistory;
    readonly legacyThreadMigration?: EnvironmentServers.EnvironmentServerLifecycleState["legacyThreadMigration"];
    readonly respond: (attempt: number) => Effect.Effect<WrappedHistory>;
  }) =>
    Effect.gen(function* () {
      const lifecycle =
        yield* SubscriptionRef.make<EnvironmentServers.EnvironmentServerLifecycleState>({
          ...EnvironmentServers.EMPTY_SERVER_LIFECYCLE_STATE,
          legacyThreadMigration:
            input.legacyThreadMigration ??
            Option.some({
              status: "running",
              totalThreadCount: 1,
            }),
        });
      const projection = yield* SubscriptionRef.make(Option.none<ServerConfigProjection>());
      const connectionState = yield* SubscriptionRef.make({
        phase: "connected" as const,
        attempt: 0,
        lastFailure: null,
        connectedAt: 0,
        lastHeartbeatAt: 0,
        confirmedResumes: 0,
      });
      const attempts = yield* Ref.make(0);
      const savedPayloads = yield* Ref.make<ReadonlyArray<string>>([]);
      const rpcSession = {
        client: {
          "server.getWrappedHistory": () =>
            Ref.updateAndGet(attempts, (count) => count + 1).pipe(Effect.flatMap(input.respond)),
        },
        state: {
          scopes: ["diagnostics:read", "orchestration:read"],
        },
      };
      const sessionRef = yield* SubscriptionRef.make(Option.some(rpcSession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: { environmentId: ENVIRONMENT_ID, label: "Local" },
        state: connectionState,
        session: sessionRef,
        prepared: yield* SubscriptionRef.make(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
        new Map([[ENVIRONMENT_ID, supervisor.target]]),
      );
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _id,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run,
        followStream,
        stateChanges: () => SubscriptionRef.changes(connectionState),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const queryStore = {
        load: () =>
          Effect.succeed(input.saved ? Option.some(JSON.stringify(input.saved)) : Option.none()),
        save: (_environmentId: EnvironmentId, _key: string, payload: string) =>
          Ref.update(savedPayloads, (list) => [...list, payload]),
      };
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentServers.EnvironmentServers, {
            projection: () => SubscriptionRef.changes(projection),
            workspaceSnapshots: () => Stream.empty,
            lifecycle: () => SubscriptionRef.changes(lifecycle),
          } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(EnvironmentQueryStore, queryStore),
          cacheOf({}),
        ),
      );
      const server = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(null),
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      return { server, lifecycle, attempts, savedPayloads, registry, sessionRef };
    });

  it.effect("re-reads saved partial history and refreshes when legacy migration completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const partial = baseHistory();
        const restored = baseHistory({
          prompts: Array.from({ length: 24 }, (_, index) => ({
            t: 0,
            at: Date.parse(`2026-06-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`),
            f: "codex" as const,
            m: 0,
          })),
          threadsRestored: 1,
        });
        const { countsPaths: _countsPaths, ...pendingReply } = baseHistory();
        const harness = yield* makeWrappedHarness({
          saved: partial,
          respond: (attempt) => Effect.succeed(attempt === 1 ? pendingReply : restored),
        });
        const atom = harness.server.wrappedHistory({ environmentId: ENVIRONMENT_ID, input: {} });
        const values = yield* Queue.unbounded<AsyncResult.AsyncResult<WrappedHistory, Error>>();
        harness.registry.subscribe(atom, (result) => Queue.offerUnsafe(values, result), {
          immediate: true,
        });

        const waitForSettled = (predicate: (value: WrappedHistory) => boolean) =>
          Effect.gen(function* () {
            while (true) {
              const current = yield* Queue.take(values);
              if (AsyncResult.isFailure(current)) {
                expect.unreachable(Cause.pretty(current.cause));
              }
              if (AsyncResult.isSuccess(current) && !current.waiting && predicate(current.value)) {
                return current.value;
              }
            }
          });

        // First emission while connectionAtom initializes is the saved snapshot; wait for the RPC answer.
        yield* waitForSettled((value) => value.countsPaths === undefined);
        expect(yield* Ref.get(harness.attempts)).toBe(1);

        yield* SubscriptionRef.update(harness.lifecycle, (state) => ({
          ...state,
          legacyThreadMigration: Option.some({
            status: "complete" as const,
            totalThreadCount: 1,
          }),
        }));

        const second = yield* waitForSettled((value) => value.prompts.length === 24);
        expect(second.threadsRestored).toBe(1);
        expect(yield* Ref.get(harness.attempts)).toBe(2);

        // Once threadsRestored is saved, unrelated migration updates must not re-read.
        yield* SubscriptionRef.update(harness.lifecycle, (state) => ({
          ...state,
          legacyThreadMigration: Option.some({
            status: "running" as const,
            totalThreadCount: 1,
          }),
        }));
        yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.attempts)).toBe(2);
      }),
    ),
  );

  it.effect("marks a saved history without threadsRestored as loading while replacing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const harness = yield* makeWrappedHarness({
          saved: baseHistory(),
          respond: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(baseHistory({ threadsRestored: 1 })),
            ),
        });
        const presentationsAtom = Atom.make(
          new Map([
            [
              ENVIRONMENT_ID,
              {
                connection: { phase: "connected" as const },
                entry: { target: { environmentId: ENVIRONMENT_ID, label: "Local" } },
                serverConfig: null,
              },
            ],
          ]),
        ) as unknown as Parameters<typeof createWrappedViewAtom>[0]["presentationsAtom"];
        const sessionStateAtom = (() =>
          Atom.make(
            AsyncResult.success({
              authenticated: true,
              scopes: ["diagnostics:read", "orchestration:read"],
            }),
          )) as unknown as Parameters<typeof createWrappedViewAtom>[0]["sessionStateAtom"];
        const viewAtom = createWrappedViewAtom({
          presentationsAtom,
          sessionStateAtom,
          server: harness.server,
        })("UTC");
        const statuses = yield* Queue.unbounded<string | undefined>();
        harness.registry.subscribe(
          viewAtom,
          (view) => Queue.offerUnsafe(statuses, view.environments[0]?.status),
          { immediate: true },
        );
        yield* Deferred.await(started);
        while ((yield* Queue.take(statuses)) !== "loading") {
          // drain the initial offline snapshot emitted before connectionAtom initializes
        }
        expect(harness.registry.get(viewAtom).environments[0]?.status).toBe("loading");

        yield* Deferred.succeed(release, undefined);
        while ((yield* Queue.take(statuses)) !== "ready") {
          // drain intermediate loading states
        }
        expect(harness.registry.get(viewAtom).environments[0]?.status).toBe("ready");
      }),
    ),
  );

  const promptsOf = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      t: 0,
      at: Date.parse(`2026-06-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`),
      f: "codex" as const,
      m: 0,
    }));

  const makeWrappedViewAtom = (server: ReturnType<typeof createServerEnvironmentAtoms>) =>
    createWrappedViewAtom({
      presentationsAtom: Atom.make(
        new Map([
          [
            ENVIRONMENT_ID,
            {
              connection: { phase: "connected" as const },
              entry: { target: { environmentId: ENVIRONMENT_ID, label: "Local" } },
              serverConfig: null,
            },
          ],
        ]),
      ) as unknown as Parameters<typeof createWrappedViewAtom>[0]["presentationsAtom"],
      sessionStateAtom: (() =>
        Atom.make(
          AsyncResult.success({
            authenticated: true,
            scopes: ["diagnostics:read", "orchestration:read"],
          }),
        )) as unknown as Parameters<typeof createWrappedViewAtom>[0]["sessionStateAtom"],
      server,
    })("UTC");

  it.effect("keeps a settled partial reply loading while migration runs until completion", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { countsPaths: _countsPaths, ...partialReply } = baseHistory({
          prompts: promptsOf(20),
        });
        const completeReply = baseHistory({
          prompts: promptsOf(24),
          threadsRestored: 1,
        });
        const harness = yield* makeWrappedHarness({
          respond: (attempt) => Effect.succeed(attempt === 1 ? partialReply : completeReply),
        });
        const viewAtom = makeWrappedViewAtom(harness.server);
        const historyAtom = harness.server.wrappedHistory({
          environmentId: ENVIRONMENT_ID,
          input: {},
        });
        const historyResults =
          yield* Queue.unbounded<AsyncResult.AsyncResult<WrappedHistory, Error>>();
        const views = yield* Queue.unbounded<Atom.Type<typeof viewAtom>>();
        harness.registry.subscribe(
          historyAtom,
          (result) => Queue.offerUnsafe(historyResults, result),
          { immediate: true },
        );
        harness.registry.subscribe(viewAtom, (view) => Queue.offerUnsafe(views, view), {
          immediate: true,
        });

        while (true) {
          const current = yield* Queue.take(historyResults);
          if (AsyncResult.isFailure(current)) {
            expect.unreachable(Cause.pretty(current.cause));
          }
          if (AsyncResult.isSuccess(current) && !current.waiting) {
            expect(current.value.threadsRestored).toBeUndefined();
            expect(current.value.prompts).toHaveLength(20);
            break;
          }
        }
        expect(yield* Ref.get(harness.attempts)).toBe(1);
        const whileMigrating = harness.registry.get(viewAtom);
        expect(whileMigrating.environments[0]?.status).toBe("loading");
        expect(whileMigrating.isLoading).toBe(true);

        yield* SubscriptionRef.update(harness.lifecycle, (state) => ({
          ...state,
          legacyThreadMigration: Option.some({
            status: "complete" as const,
            totalThreadCount: 1,
          }),
        }));

        while (true) {
          const view = yield* Queue.take(views);
          if (view.environments[0]?.status === "ready") {
            expect(view.isLoading).toBe(false);
            expect(view.isPending).toBe(false);
            expect(view.report?.prompts).toBe(24);
            break;
          }
        }
        expect(yield* Ref.get(harness.attempts)).toBe(2);
      }),
    ),
  );

  it.effect(
    "treats a settled reply without threadsRestored as ready when migration is absent",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const olderReply = baseHistory({ prompts: promptsOf(20) });
          const harness = yield* makeWrappedHarness({
            legacyThreadMigration: Option.none(),
            respond: () => Effect.succeed(olderReply),
          });
          const viewAtom = makeWrappedViewAtom(harness.server);
          const views = yield* Queue.unbounded<Atom.Type<typeof viewAtom>>();
          harness.registry.subscribe(viewAtom, (view) => Queue.offerUnsafe(views, view), {
            immediate: true,
          });

          while (true) {
            const view = yield* Queue.take(views);
            if (view.environments[0]?.status === "ready") {
              expect(view.isLoading).toBe(false);
              expect(view.isPending).toBe(false);
              expect(view.report?.prompts).toBe(20);
              break;
            }
          }
        }),
      ),
  );

  it.effect("does not prefer a saved partial history over a spend-less complete reply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { spend: _spend, ...withoutSpend } = baseHistory({
          prompts: Array.from({ length: 24 }, (_, index) => ({
            t: 0,
            at: Date.parse(`2026-06-${String(index + 1).padStart(2, "0")}T12:00:00.000Z`),
            f: "codex" as const,
            m: 0,
          })),
          threadsRestored: 1,
        });
        const completeWithoutSpend: WrappedHistory = withoutSpend;
        const harness = yield* makeWrappedHarness({
          saved: baseHistory(),
          respond: () => Effect.succeed(completeWithoutSpend),
        });
        const atom = harness.server.wrappedHistory({ environmentId: ENVIRONMENT_ID, input: {} });
        const values = yield* Queue.unbounded<AsyncResult.AsyncResult<WrappedHistory, Error>>();
        harness.registry.subscribe(atom, (result) => Queue.offerUnsafe(values, result), {
          immediate: true,
        });
        while (true) {
          const current = yield* Queue.take(values);
          if (AsyncResult.isFailure(current)) {
            expect.unreachable(Cause.pretty(current.cause));
          }
          if (
            AsyncResult.isSuccess(current) &&
            !current.waiting &&
            current.value.prompts.length === 24
          ) {
            expect(current.value.threadsRestored).toBe(1);
            return;
          }
        }
      }),
    ),
  );
});
