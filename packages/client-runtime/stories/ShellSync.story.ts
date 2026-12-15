import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItem,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem as OrchestrationV2ShellStreamItemType,
  type OrchestrationV2ThreadShell,
  type ServerConfig as ServerConfigType,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import { BearerConnectionTarget } from "../src/connection/model.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import type * as Persistence from "../src/platform/persistence.ts";
import {
  type EnvironmentShellState,
  ShellSnapshotLoader,
  applyShellStreamEventsWithStatus,
  makeEnvironmentShellState,
} from "../src/state/shell.ts";
import {
  v2Project,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import { FakeWebSocket, type FakeHost, type FakeRpcRequestFrame } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const CACHED_SEQUENCE = 7;
const HTTP_SEQUENCE = 9;

const CURRENT_ORIGIN = {
  serverVersion: "1.0.0",
  databaseMigration: null,
  omitIdleSubagents: false,
  omitOlderSettled: false,
};
const RECENT_ORIGIN: Persistence.ShellCacheOrigin = { ...CURRENT_ORIGIN, snapshotAt: NOW - HOUR };
const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true } as const;
const FAMILY_CAPABILITIES = {
  repositoryIdentity: true,
  shellThreadFamilies: true,
  shellOlderSettled: true,
} as const;
const SHELL_WIRE_FLAGS = {
  compactShell: true,
  compactIds: true,
  acceptShellDeltas: true,
} as const;

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

const TEST_PR_LINK: ThreadPullRequestLink = {
  host: "github.com",
  repository: "t3tools/t3code",
  number: 42,
  url: "https://github.com/t3tools/t3code/pull/42",
  source: "manual",
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

const STALE_PR_LINK: ThreadPullRequestLink = {
  ...TEST_PR_LINK,
  number: 99,
  url: "https://github.com/t3tools/t3code/pull/99",
};

const encodeHttpShellSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeServerConfig = Schema.encodeSync(ServerConfig);

interface RecordedShellSub {
  readonly socket: FakeWebSocket;
  readonly request: FakeRpcRequestFrame;
  readonly input: Record<string, unknown>;
  readonly interrupted: Deferred.Deferred<void>;
  readonly send: (...items: ReadonlyArray<OrchestrationV2ShellStreamItemType>) => void;
  readonly die: (message: string) => void;
  readonly endClean: () => void;
}

interface RecordedHttpShellQuery {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
  readonly resumeFrom: number | undefined;
}

const parseHttpShellQuery = (url: URL): RecordedHttpShellQuery => ({
  omitIdleSubagents: url.searchParams.get("omitIdleSubagents") === "1",
  omitOlderSettled: url.searchParams.get("omitOlderSettled") === "1",
  resumeFrom: url.searchParams.has("resumeFrom")
    ? Number(url.searchParams.get("resumeFrom"))
    : undefined,
});

const installShellSubRecorder = Effect.fn("ShellStory.installShellSubRecorder")(function* (
  host: FakeHost,
  onSub?: (sub: RecordedShellSub, index: number) => Effect.Effect<void>,
) {
  const queue = yield* Queue.unbounded<RecordedShellSub>();
  const all: Array<RecordedShellSub> = [];
  host.setRpcHandler(
    ORCHESTRATION_V2_WS_METHODS.subscribeShell,
    ({ socket, request, interrupted }) =>
      Effect.gen(function* () {
        const sub: RecordedShellSub = {
          socket,
          request,
          input: (request.payload ?? {}) as Record<string, unknown>,
          interrupted,
          send: (...items) => {
            socket.sendChunk(
              request.id,
              items.map((item) => encodeShellStreamItem(item)),
            );
          },
          die: (message) => {
            socket.sendExitDie(request.id, new Error(message));
          },
          endClean: () => {
            socket.sendExitSuccess(request.id, null);
          },
        };
        const index = all.length;
        all.push(sub);
        yield* Queue.offer(queue, sub);
        if (onSub !== undefined) {
          yield* onSub(sub, index);
        }
        yield* Deferred.await(interrupted);
      }),
  );
  return { queue, all };
});

const startShellState = (state: Story.ClientStoryState, hostRef: Story.HostRef) =>
  state
    .registry()
    .run(hostRef.environmentId, makeEnvironmentShellState())
    .pipe(Effect.provide(state.runtimeContext()));

const awaitShellState = Effect.fn("ShellStory.awaitShellState")(function* (
  shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  predicate: (state: EnvironmentShellState) => boolean,
) {
  const current = yield* SubscriptionRef.get(shellState);
  if (predicate(current)) return current;
  return Option.getOrThrow(
    yield* SubscriptionRef.changes(shellState).pipe(Stream.filter(predicate), Stream.runHead),
  );
});

const awaitLiveAt = (
  shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  sequence: number,
) =>
  awaitShellState(
    shellState,
    (s) =>
      s.status === "live" &&
      Option.exists(s.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
  );

const httpShellJsonResponse = (
  snapshot: OrchestrationV2ShellSnapshot,
  projectIdentities?: string,
) =>
  Response.json(
    encodeHttpShellSnapshot({
      ...snapshot,
      ...(projectIdentities === undefined ? {} : { projectIdentities }),
    }),
  );

const reconnectAfterDrop = Effect.fn("ShellStory.reconnectAfterDrop")(function* (
  state: Story.ClientStoryState,
  hostRef: Story.HostRef,
  nextMinGeneration: number,
) {
  state.host(hostRef).dropSockets({ code: 1012 });
  yield* state.awaitState(hostRef.environmentId, (s) => s.phase === "backoff");
  yield* state.registry().retryNow(hostRef.environmentId);
  yield* state.awaitState(
    hostRef.environmentId,
    (s) => s.phase === "connected" && s.generation >= nextMinGeneration,
  );
});

describe("Spec: Environment Shell Synchronization", () => {
  it.effect(
    "batches shell stream deltas, ignores stale/out-of-order/unknown events, resets on authoritative snapshots, and reuses unchanged rows on reconnect",
    () => {
      const box = Story.Host.define("env-shell-batch", {
        label: "Batch Box",
        httpBaseUrl: "https://shell-batch.example.test",
        serverVersion: "1.0.0",
      });

      const story = Story.make({
        name: "shell-batching-resets-and-row-reuse",
        hosts: [box],
      });

      const makeFiftyRows = (): ReadonlyArray<OrchestrationV2ThreadShell> =>
        Array.from({ length: 50 }, (_, index) => ({
          ...v2ThreadShell,
          id: ThreadId.make(`thread-${index}`),
        }));

      return story(
        Story.Client.registerBearer(box, { bearerToken: "batch-token" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.do(
          "verifies single-batch and chunked-16 updates, stale/unknown events, authoritative reset, and row identity reuse",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(box);
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, box);
              const sub = yield* Queue.take(subs.queue);

              // Phase 1a: 16 updates in a single WS chunk emit one batched snapshot at sequence 17.
              const fiftyRows = makeFiftyRows();
              sub.send(
                { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: fiftyRows } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 1);

              const batch16Observed = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.drop(1),
                Stream.takeUntil(
                  (s) => Option.isSome(s.snapshot) && s.snapshot.value.snapshotSequence === 17,
                ),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );
              sub.send(
                ...Array.from({ length: 16 }, (_, index) => ({
                  kind: "thread.updated" as const,
                  sequence: 2 + index,
                  location: "active" as const,
                  thread: {
                    ...v2ThreadShell,
                    id: ThreadId.make(`thread-${index}`),
                    title: "Batch16",
                  },
                })),
              );
              const batch16States = Array.from(yield* Fiber.join(batch16Observed));
              expect(
                batch16States.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
              ).toEqual([17]);

              // Phase 1b: 50 updates in a single WS chunk are batched 16-at-a-time by the real RPC stream into [17, 33, 49, 51].
              sub.send(
                { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: fiftyRows } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 1);

              const singleBatchObserved = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.drop(1),
                Stream.takeUntil(
                  (s) => Option.isSome(s.snapshot) && s.snapshot.value.snapshotSequence === 51,
                ),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );
              sub.send(
                ...Array.from({ length: 50 }, (_, index) => ({
                  kind: "thread.updated" as const,
                  sequence: 2 + index,
                  location: "active" as const,
                  thread: {
                    ...v2ThreadShell,
                    id: ThreadId.make(`thread-${index}`),
                    title: "Updated",
                  },
                })),
              );
              const singleStates = Array.from(yield* Fiber.join(singleBatchObserved));
              expect(
                singleStates.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
              ).toEqual([17, 33, 49, 51]);
              expect(
                Option.getOrThrow(singleStates.at(-1)!.snapshot).threads.map((t) => t.id),
              ).toEqual(Array.from({ length: 50 }, (_, i) => `thread-${i}`));

              // Pure reducer invariants: O(N) single-pass batch indexing and unknown future event kinds ignored.
              let rowVisits = 0;
              const instrumentedRows = Array.from({ length: 50 }, (_, index) => ({
                ...v2ThreadShell,
                get id() {
                  rowVisits += 1;
                  return ThreadId.make(`thread-${index}`);
                },
              }));
              const instrumentedUpdates = Array.from({ length: 50 }, (_, index) => ({
                kind: "thread.updated" as const,
                sequence: 2 + index,
                location: "active" as const,
                thread: {
                  ...v2ThreadShell,
                  get id() {
                    rowVisits += 1;
                    return ThreadId.make(`thread-${index}`);
                  },
                  title: "Indexed",
                },
              }));
              const batchedIndexed = applyShellStreamEventsWithStatus(
                { ...LIVE_SHELL_SNAPSHOT, threads: instrumentedRows },
                instrumentedUpdates,
              );
              expect(batchedIndexed.snapshot.snapshotSequence).toBe(51);
              expect(rowVisits).toBeLessThanOrEqual(50 * 6);

              const withUnknown = applyShellStreamEventsWithStatus(
                Option.getOrThrow(singleStates.at(-1)!.snapshot),
                [
                  { kind: "future.event", sequence: 99 } as never,
                  {
                    kind: "thread.removed",
                    sequence: 52,
                    location: "active",
                    threadId: ThreadId.make("thread-0"),
                  },
                ],
              );
              expect(withUnknown.missingPatchTarget).toBe(false);
              expect(withUnknown.snapshot.snapshotSequence).toBe(52);

              // Phase 2: Chunked 16-event batches emit exact sequences [17, 33, 49, 51].
              sub.send(
                { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: fiftyRows } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 1);

              const chunkedObserved = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.drop(1),
                Stream.takeUntil(
                  (s) => Option.isSome(s.snapshot) && s.snapshot.value.snapshotSequence === 51,
                ),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );
              const fiftyUpdates = Array.from({ length: 50 }, (_, index) => ({
                kind: "thread.updated" as const,
                sequence: 2 + index,
                location: "active" as const,
                thread: {
                  ...v2ThreadShell,
                  id: ThreadId.make(`thread-${index}`),
                  title: "Chunked",
                },
              }));
              for (let offset = 0; offset < fiftyUpdates.length; offset += 16) {
                sub.send(...fiftyUpdates.slice(offset, offset + 16));
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
              }
              const chunkedStates = Array.from(yield* Fiber.join(chunkedObserved));
              expect(
                chunkedStates.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
              ).toEqual([17, 33, 49, 51]);
              const beforeRemovalGen = chunkedStates.at(-1)!.generation;

              // Phase 3: Stale thread.removed (<= cursor) ignored; live removal tracked with stable generation.
              sub.send(
                {
                  kind: "thread.removed",
                  sequence: 52,
                  location: "active",
                  threadId: ThreadId.make("thread-0"),
                },
                {
                  kind: "thread.removed",
                  sequence: 51,
                  location: "active",
                  threadId: ThreadId.make("thread-1"),
                },
              );
              const removedState = yield* awaitLiveAt(shellState, 52);
              expect(removedState.generation).toBe(beforeRemovalGen);
              expect([...removedState.removedAt]).toEqual([[ThreadId.make("thread-0"), 52]]);

              // Phase 4: Authoritative snapshot rewinds cursor, bumps generation, clears removedAt, applies trailing deltas.
              const resetRow: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("reset-row"),
              };
              sub.send(
                {
                  kind: "thread.removed",
                  sequence: 52,
                  location: "active",
                  threadId: ThreadId.make("thread-0"),
                },
                {
                  kind: "snapshot",
                  snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 2, threads: [resetRow] },
                },
                {
                  kind: "thread.removed",
                  sequence: 2,
                  location: "active",
                  threadId: resetRow.id,
                },
                {
                  kind: "thread.updated",
                  sequence: 3,
                  location: "active",
                  thread: { ...resetRow, title: "After reset" },
                },
                { kind: "synchronized" },
                {
                  kind: "thread.updated",
                  sequence: 4,
                  location: "active",
                  thread: { ...resetRow, title: "After completion" },
                },
              );
              const resetState = yield* awaitLiveAt(shellState, 4);
              expect(resetState.status).toBe("live");
              expect(resetState.generation).toBeGreaterThan(removedState.generation);
              expect(resetState.removedAt.size).toBe(0);
              expect(Option.getOrThrow(resetState.snapshot).threads).toHaveLength(1);
              expect(Option.getOrThrow(resetState.snapshot).threads).toMatchObject([
                { ...resetRow, title: "After completion" },
              ]);

              // Phase 5: Authoritative reconnect snapshot reuses deeply equal rows and does not backfill omitted pullRequests.
              const renamed: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("renamed-thread"),
              };
              const linked: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("linked-thread"),
                pullRequests: [TEST_PR_LINK],
              };
              sub.send({
                kind: "snapshot",
                snapshot: {
                  ...LIVE_SHELL_SNAPSHOT,
                  snapshotSequence: 2,
                  threads: [v2ThreadShell, renamed, linked],
                },
              });
              const previous = Option.getOrThrow((yield* awaitLiveAt(shellState, 2)).snapshot);

              const { pullRequests: _omittedLinks, ...unlinked } = linked;
              sub.send({
                kind: "snapshot",
                snapshot: {
                  ...previous,
                  snapshotSequence: 3,
                  threads: [
                    { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
                    { ...renamed, title: "Renamed on reconnect" },
                    unlinked,
                  ],
                },
              });
              const replacement = Option.getOrThrow((yield* awaitLiveAt(shellState, 3)).snapshot);
              expect(replacement.threads[0]).toBe(previous.threads[0]);
              expect(replacement.threads[1]).not.toBe(previous.threads[1]);
              expect(replacement.threads[1]?.title).toBe("Renamed on reconnect");
              expect(replacement.threads[2]?.pullRequests).toBeUndefined();
            }),
        ),
      );
    },
  );

  it.effect(
    "debounces shell cache writes, skips unchanged cursor and enrichment updates, persists resets, and flushes changed rows on scope close",
    () => {
      const box = Story.Host.define("env-shell-persist", {
        label: "Persist Box",
        httpBaseUrl: "https://shell-persist.example.test",
        serverVersion: "1.0.0",
      });

      const story = Story.make({
        name: "shell-persistence-debouncing",
        hosts: [box],
      });

      return story(
        Story.Client.registerBearer(box, { bearerToken: "persist-token" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.do(
          "verifies shellSaves skipping unchanged rows and flushing on debounce & scope close",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(box);
              const subs = yield* installShellSubRecorder(host);
              const saved: Array<readonly [number, string | undefined]> = [];
              state.storage.beforeSaveShell = (_envId, snapshot) =>
                Effect.sync(() => {
                  saved.push([snapshot.snapshotSequence, snapshot.projects[0]?.title]);
                });

              yield* Effect.scoped(
                Effect.gen(function* () {
                  const shellState = yield* startShellState(state, box);
                  const sub = yield* Queue.take(subs.queue);

                  sub.send(
                    { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT },
                    { kind: "synchronized" },
                  );
                  yield* awaitLiveAt(shellState, 1);

                  // Initial debounced write after 500ms.
                  yield* TestClock.adjust("500 millis");
                  expect(state.storage.counters.shellSaves).toBe(1);
                  expect(saved).toEqual([[1, v2Project.title]]);

                  // Cursor-only advance with unchanged row skips disk write over 10s interval.
                  sub.send({
                    kind: "thread.updated",
                    sequence: 10,
                    location: "active",
                    thread: v2ThreadShell,
                  });
                  const atTen = Option.getOrThrow((yield* awaitLiveAt(shellState, 10)).snapshot);
                  yield* TestClock.adjust("10 seconds");
                  expect(state.storage.counters.shellSaves).toBe(1);

                  // Repo-identity enrichment refresh with equal projects also skips disk write.
                  sub.send({
                    kind: "snapshot",
                    snapshot: {
                      ...atTen,
                      projects: atTen.projects.map((p) => ({ ...p })),
                    },
                    resolvedRepositoryIdentityRoots: atTen.projects.map((p) => p.workspaceRoot),
                  });
                  yield* Effect.yieldNow;
                  yield* TestClock.adjust("10 seconds");
                  expect(state.storage.counters.shellSaves).toBe(1);
                  expect(
                    Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)
                      .snapshotSequence,
                  ).toBe(10);

                  // Authoritative reset to lower sequence persists on next interval.
                  sub.send({
                    kind: "snapshot",
                    snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 4 },
                  });
                  yield* awaitLiveAt(shellState, 4);
                  yield* TestClock.adjust("10 seconds");
                  expect(state.storage.counters.shellSaves).toBe(2);

                  // Same-sequence content change flushes on scope finalizer without waiting 10s.
                  sub.send({
                    kind: "snapshot",
                    snapshot: {
                      ...LIVE_SHELL_SNAPSHOT,
                      snapshotSequence: 4,
                      projects: [{ ...v2Project, title: "Changed at same sequence" }],
                    },
                  });
                  yield* awaitShellState(shellState, (s) =>
                    Option.exists(
                      s.snapshot,
                      (snap) => snap.projects[0]?.title === "Changed at same sequence",
                    ),
                  );
                }),
              );

              expect(state.storage.counters.shellSaves).toBe(3);
              expect(saved).toEqual([
                [1, v2Project.title],
                [4, v2Project.title],
                [4, "Changed at same sequence"],
              ]);
              expect(state.storage.shellCache.get(box.environmentId)?.projects[0]?.title).toBe(
                "Changed at same sequence",
              );
            }),
        ),
      );
    },
  );

  it.effect(
    "publishes only meaningful shell status transitions and handles shell omissions, enrichment, reconnect resume, and migration reload",
    () => {
      const statusBox = Story.Host.define("env-shell-status", {
        label: "Status Box",
        httpBaseUrl: "https://shell-status.example.test",
        serverVersion: "1.0.0",
      });
      const familyBox = Story.Host.define("env-shell-family", {
        label: "Family Box",
        httpBaseUrl: "https://shell-family.example.test",
        serverVersion: "1.0.0",
        serverConfig: {
          shellThreadFamilies: true,
          shellOlderSettled: true,
        },
      });

      const story = Story.make({
        name: "shell-status-omissions-and-migration",
        hosts: [statusBox, familyBox],
      });

      return story(
        // Phase 1: Status transitions suppress noisy intermediate stages (preparing / opening / synchronizing).
        Story.Client.registerBearer(statusBox, { bearerToken: "status-token" }),
        Story.Client.awaitConnected(statusBox, { minGeneration: 1 }),
        Story.do(
          "verifies status publishes only live -> cached -> synchronizing -> cached",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(statusBox);
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, statusBox);
              const first = yield* Queue.take(subs.queue);
              first.send(
                { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 1);

              let cachedCount = 0;
              const statusesFiber = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.map((s) => s.status),
                Stream.takeUntil((status) => status === "cached" && ++cachedCount === 2),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );

              // Hold initialConfig so reconnect walks through backoff -> preparing -> opening -> synchronizing -> backoff.
              const holdConfig = yield* Deferred.make<void>();
              host.setDeferInitialConfig(holdConfig);
              host.dropSockets({ code: 1012 });
              yield* state.awaitState(statusBox.environmentId, (s) => s.phase === "backoff");
              yield* TestClock.adjust("500 millis");
              yield* state.awaitState(
                statusBox.environmentId,
                (s) => s.phase === "connecting" && s.stage === "synchronizing",
              );
              const reopened = yield* host.awaitSocket(1);
              while (reopened.readyState === FakeWebSocket.CONNECTING) {
                yield* Effect.yieldNow;
              }
              host.dropSockets({ code: 1012 });
              yield* state.awaitState(statusBox.environmentId, (s) => s.phase === "backoff");

              expect(Array.from(yield* Fiber.join(statusesFiber))).toEqual([
                "live",
                "cached",
                "synchronizing",
                "cached",
              ]);
              host.setDeferInitialConfig(null);
              yield* Deferred.succeed(holdConfig, undefined);
              yield* state.registry().retryNow(statusBox.environmentId);
              yield* state.awaitState(statusBox.environmentId, (s) => s.phase === "connected");
            }),
        ),
        // Phase 2: Omissions opt-in over HTTP & WS, non-authoritative enrichment, reconnect resume, and databaseMigration reload.
        Story.Host.configure(familyBox, "set databaseMigration=70 and serve HTTP shell", (host) => {
          host.serverConfig = {
            ...host.serverConfig,
            environment: { ...host.descriptor, databaseMigration: 70 },
          };
        }),
        Story.Client.registerBearer(familyBox, { bearerToken: "family-token" }),
        Story.Client.awaitConnected(familyBox, { minGeneration: 1 }),
        Story.do(
          "verifies HTTP & WS omission opt-in, enrichment vs authoritative generation, reconnect resume, and migration reload",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(familyBox);
              const httpQueries: Array<RecordedHttpShellQuery> = [];
              host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
                Effect.sync(() => {
                  httpQueries.push(parseHttpShellQuery(url));
                  return httpShellJsonResponse(LIVE_SHELL_SNAPSHOT);
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, familyBox);

              const first = yield* Queue.take(subs.queue);
              expect(first.input).toMatchObject({
                afterSequence: 1,
                omitIdleSubagents: true,
                omitOlderSettled: true,
              });
              expect(httpQueries).toEqual([
                { omitIdleSubagents: true, omitOlderSettled: true, resumeFrom: undefined },
              ]);
              const loaded = yield* awaitShellState(shellState, (s) => s.generation > 0);
              expect(loaded.removedAt.size).toBe(0);

              // Enrichment refresh is not authoritative; removal keeps loaded generation.
              const gone = ThreadId.make("thread-gone");
              first.send(
                {
                  kind: "snapshot",
                  snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [] },
                  resolvedRepositoryIdentityRoots: [],
                },
                {
                  kind: "thread.removed",
                  sequence: 2,
                  location: "active",
                  threadId: gone,
                },
              );
              const removed = yield* awaitShellState(shellState, (s) => s.removedAt.size > 0);
              expect(removed.generation).toBe(loaded.generation);
              expect(removed.removedAt.get(gone)).toBe(2);

              // Authoritative snapshot bumps generation and clears removedAt.
              first.send({
                kind: "snapshot",
                snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 },
              });
              const reset = yield* awaitShellState(
                shellState,
                (s) => s.generation > loaded.generation,
              );
              expect(reset.removedAt.size).toBe(0);

              // Normal reconnect resumes from cursor 5 with 0 extra HTTP loads.
              yield* reconnectAfterDrop(state, familyBox, 2);
              const resumed = yield* Queue.take(subs.queue);
              expect(resumed.input).toMatchObject({
                afterSequence: 5,
                omitIdleSubagents: true,
                omitOlderSettled: true,
              });
              expect(httpQueries).toHaveLength(1);

              // Bumped databaseMigration forces a full HTTP reload.
              host.serverConfig = {
                ...host.serverConfig,
                environment: { ...host.descriptor, databaseMigration: 71 },
              };
              yield* reconnectAfterDrop(state, familyBox, 3);
              yield* Queue.take(subs.queue);
              expect(httpQueries).toHaveLength(2);
            }),
        ),
      );
    },
  );

  it.effect.each([
    { label: "a recent matching origin", origin: RECENT_ORIGIN, resumes: true },
    { label: "no origin", origin: undefined, resumes: false },
    {
      label: "another migration",
      origin: { ...RECENT_ORIGIN, databaseMigration: 70 },
      resumes: false,
    },
    {
      label: "another server version",
      origin: { ...RECENT_ORIGIN, serverVersion: "0.9.0" },
      resumes: false,
    },
    {
      label: "a 12 hour old origin",
      origin: { ...RECENT_ORIGIN, snapshotAt: NOW - 12 * HOUR },
      resumes: false,
    },
  ])(
    "validates cold-start shell cache origin: $label (resumes: $resumes)",
    ({ origin, resumes }) => {
      const box = Story.Host.define("env-cold-origin", {
        label: "Cold Start Box",
        httpBaseUrl: "https://shell-cold.example.test",
        serverVersion: "1.0.0",
      });

      const story = Story.make({
        name: `cold-start-${resumes ? "resume" : "reload"}`,
        hosts: [box],
        seedStorage: (storage) => {
          storage.shellCache.set(box.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            ...(origin === undefined ? {} : { origin }),
          });
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Client.registerBearer(box, { bearerToken: "cold-token" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.do("boot shell state and verify cold-start resume vs HTTP reload", (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            let httpLoads = 0;
            host.setHttpHandler("/api/orchestration/shell", () =>
              Effect.sync(() => {
                httpLoads += 1;
                return httpShellJsonResponse(
                  { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                  `identities-${httpLoads}`,
                );
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            const shellState = yield* startShellState(state, box);

            const first = yield* Queue.take(subs.queue);
            const sequence = resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE;
            expect(first.input).toMatchObject({ afterSequence: sequence });
            if (resumes) {
              expect(first.input).toMatchObject({ httpSnapshotFallback: true });
            } else {
              expect(first.input).not.toHaveProperty("httpSnapshotFallback");
            }
            expect(httpLoads).toBe(resumes ? 0 : 1);

            first.send({ kind: "synchronized" });
            const live = yield* awaitLiveAt(shellState, sequence);
            expect(live.generation).toBeGreaterThan(0);

            if (!resumes) {
              yield* TestClock.adjust("500 millis");
              expect(state.storage.shellCache.get(box.environmentId)).toMatchObject({
                snapshotSequence: HTTP_SEQUENCE,
                origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
              });
            }
          }),
        ),
      );
    },
  );

  it.effect(
    "preloads shell over HTTP on prepared relay routes, handles omission mismatches, expiry, and credential rotation",
    () => {
      const noCacheRelay = Story.Host.define("env-early-nocache", {
        label: "Early NoCache",
        httpBaseUrl: "https://early-nocache.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const resumableRelay = Story.Host.define("env-early-resumable", {
        label: "Early Resumable",
        httpBaseUrl: "https://early-resumable.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const nonResumableRelay = Story.Host.define("env-early-nonresumable", {
        label: "Early NonResumable",
        httpBaseUrl: "https://early-nonresumable.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const expiringRelay = Story.Host.define("env-early-expiring", {
        label: "Early Expiring",
        httpBaseUrl: "https://early-expiring.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const mismatchRelay = Story.Host.define("env-early-mismatch", {
        label: "Early Mismatch",
        httpBaseUrl: "https://early-mismatch.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: false, shellOlderSettled: false },
      });
      const rotateBox = Story.Host.define("env-cred-rotate", {
        label: "Rotate Box",
        httpBaseUrl: "https://cred-rotate.example.test",
        serverVersion: "1.0.0",
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });

      const story = Story.make({
        name: "early-http-preload-and-credential-rotation",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [
          noCacheRelay,
          resumableRelay,
          nonResumableRelay,
          expiringRelay,
          mismatchRelay,
          rotateBox,
        ],
        seedStorage: (storage) => {
          const familyOrigin: Persistence.ShellCacheOrigin = {
            ...RECENT_ORIGIN,
            ...FAMILY_FLAGS,
          };
          storage.shellCache.set(noCacheRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
          });
          storage.shellCache.set(resumableRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: familyOrigin,
          });
          storage.shellCache.set(nonResumableRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: familyOrigin,
          });
          storage.shellCache.set(expiringRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: { ...familyOrigin, snapshotAt: NOW - 12 * HOUR + 1 },
          });
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Relay.linkHost(noCacheRelay),
        Story.Relay.linkHost(resumableRelay),
        Story.Relay.linkHost(nonResumableRelay),
        Story.Relay.linkHost(expiringRelay),
        Story.Relay.linkHost(mismatchRelay),

        // 1. No resumable origin: early HTTP preload renders non-live rows before initialConfig settles and passes knownProjectIdentities.
        Story.do("preloads HTTP on prepared relay with no resumable origin", (state) =>
          Effect.gen(function* () {
            const host = state.host(noCacheRelay);
            const configGate = yield* Deferred.make<void>();
            host.setDeferInitialConfig(configGate);
            const queries: Array<RecordedHttpShellQuery> = [];
            host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
              Effect.sync(() => {
                queries.push(parseHttpShellQuery(url));
                return httpShellJsonResponse(
                  { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                  `identities-${queries.length}`,
                );
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerRelay(noCacheRelay).run(state);
            const shellState = yield* startShellState(state, noCacheRelay);

            // Early HTTP rows appear before initialConfig resolves, non-live with generation > 0.
            const early = yield* awaitShellState(shellState, (s) =>
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === HTTP_SEQUENCE),
            );
            expect(early.status).not.toBe("live");
            expect(early.generation).toBeGreaterThan(0);
            expect(queries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);

            const sub = yield* Queue.take(subs.queue);
            expect(sub.input).toMatchObject({
              afterSequence: HTTP_SEQUENCE,
              knownProjectIdentities: "identities-1",
              ...FAMILY_FLAGS,
            });
            expect(sub.input).not.toHaveProperty("httpSnapshotFallback");

            yield* Deferred.succeed(configGate, undefined);
            yield* state.awaitState(noCacheRelay.environmentId, (s) => s.phase === "connected");
            sub.send({ kind: "synchronized" });
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
            expect(queries).toHaveLength(1);
          }),
        ),

        // 2. Resumable cache: HTTP endpoint handles resumeFrom -> { resumable: true } and WS resumes with httpSnapshotFallback.
        Story.do("handles { resumable: true } early HTTP answer on relay", (state) =>
          Effect.gen(function* () {
            const host = state.host(resumableRelay);
            const queries: Array<RecordedHttpShellQuery> = [];
            host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
              Effect.sync(() => {
                queries.push(parseHttpShellQuery(url));
                return Response.json({ resumable: true });
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerRelay(resumableRelay).run(state);
            yield* state.registry().setEnabled(resumableRelay.environmentId, false);
            const shellState = yield* startShellState(state, resumableRelay);
            yield* state.registry().setEnabled(resumableRelay.environmentId, true);
            yield* state.awaitState(resumableRelay.environmentId, (s) => s.phase === "connected");

            const sub = yield* Queue.take(subs.queue);
            expect(sub.input).toMatchObject({
              afterSequence: CACHED_SEQUENCE,
              httpSnapshotFallback: true,
              ...FAMILY_FLAGS,
            });
            expect(sub.input).not.toHaveProperty("knownProjectIdentities");
            // Verify real ShellSnapshotLoader decodes { resumable: true } for resumeFrom=CACHED_SEQUENCE over HTTP.
            const prepared = (yield* state.currentPrepared(resumableRelay.environmentId))!;
            const loader = Context.get(
              state.runtimeContext(),
              ShellSnapshotLoader.ShellSnapshotLoader,
            );
            const httpAnswer = yield* loader.load(prepared, {
              ...FAMILY_FLAGS,
              resumeFrom: CACHED_SEQUENCE,
            });
            expect(httpAnswer).toEqual(Option.some({ resumable: true }));
            expect(queries.at(-1)).toEqual({ ...FAMILY_FLAGS, resumeFrom: CACHED_SEQUENCE });

            sub.send({ kind: "synchronized" });
            yield* awaitLiveAt(shellState, CACHED_SEQUENCE);
          }),
        ),

        // 3. Non-resumable cache: server answers full HTTP snapshot instead of resumable, WS subscribes with knownProjectIdentities.
        Story.do("handles non-resumable full HTTP snapshot with knownProjectIdentities", (state) =>
          Effect.gen(function* () {
            const host = state.host(nonResumableRelay);
            const queries: Array<RecordedHttpShellQuery> = [];
            host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
              Effect.sync(() => {
                queries.push(parseHttpShellQuery(url));
                return httpShellJsonResponse(
                  { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                  `identities-${queries.length}`,
                );
              }),
            );
            const subs = yield* installShellSubRecorder(host, (sub) =>
              Effect.sync(() => {
                // If socket raced ahead before early HTTP finished, refuse resume so HTTP reload completes.
                if (sub.input.afterSequence === CACHED_SEQUENCE) {
                  sub.send({ kind: "snapshot-required" });
                }
              }),
            );
            yield* Story.Client.registerRelay(nonResumableRelay).run(state);
            yield* state.registry().setEnabled(nonResumableRelay.environmentId, false);
            const shellState = yield* startShellState(state, nonResumableRelay);
            yield* state.registry().setEnabled(nonResumableRelay.environmentId, true);
            yield* state.awaitState(
              nonResumableRelay.environmentId,
              (s) => s.phase === "connected",
            );

            // Wait for subscription at HTTP_SEQUENCE with knownProjectIdentities.
            let finalSub = yield* Queue.take(subs.queue);
            if (finalSub.input.afterSequence === CACHED_SEQUENCE) {
              finalSub = yield* Queue.take(subs.queue);
            }
            expect(finalSub.input).toMatchObject({
              afterSequence: HTTP_SEQUENCE,
              knownProjectIdentities: `identities-${queries.length}`,
              ...FAMILY_FLAGS,
            });
            expect(finalSub.input).not.toHaveProperty("httpSnapshotFallback");
            expect(queries.length).toBeGreaterThanOrEqual(1);
            expect(queries.every((q) => q.omitIdleSubagents && q.omitOlderSettled)).toBe(true);

            finalSub.send({ kind: "synchronized" });
            const live = yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
            expect(live.generation).toBeGreaterThan(0);
          }),
        ),

        // 4. Cache expiring mid-handshake (1ms crosses 12h limit while ws-ticket is in-flight) forces full HTTP reload.
        Story.do("reloads when cache expires mid-handshake before socket is ready", (state) =>
          Effect.gen(function* () {
            const host = state.host(expiringRelay);
            const ticketStarted = yield* Deferred.make<void>();
            const ticketGate = yield* Deferred.make<void>();
            host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(ticketStarted, undefined);
                yield* Deferred.await(ticketGate);
                return Response.json({
                  ticket: "ws-ticket-expiring",
                  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000)),
                });
              }),
            );
            const queries: Array<RecordedHttpShellQuery> = [];
            host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
              Effect.sync(() => {
                queries.push(parseHttpShellQuery(url));
                return url.searchParams.has("resumeFrom")
                  ? Response.json({ resumable: true })
                  : httpShellJsonResponse(
                      { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                      `identities-${queries.length}`,
                    );
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerRelay(expiringRelay).run(state);
            const shellState = yield* startShellState(state, expiringRelay);
            // Connection starts at NOW (cache still valid by 1ms); expire cache mid-handshake while ticket is held.
            yield* Deferred.await(ticketStarted);
            yield* TestClock.adjust("1 millis");
            yield* Deferred.succeed(ticketGate, undefined);
            yield* state.awaitState(expiringRelay.environmentId, (s) => s.phase === "connected");

            const sub = yield* Queue.take(subs.queue);
            expect(queries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);
            expect(sub.input).toMatchObject({
              afterSequence: HTTP_SEQUENCE,
              knownProjectIdentities: "identities-1",
            });
            expect(sub.input).not.toHaveProperty("httpSnapshotFallback");
            sub.send({ kind: "synchronized" });
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
          }),
        ),

        // 5. Live config disagreeing with descriptor omissions discards descriptor rows, reloads HTTP with live flags, and saves new origin.
        Story.do(
          "reloads HTTP with live flags when live config disagrees with descriptor omissions",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(mismatchRelay);
              const configGate = yield* Deferred.make<void>();
              host.setDeferInitialConfig(configGate);
              const queries: Array<RecordedHttpShellQuery> = [];
              host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
                Effect.sync(() => {
                  const seq = HTTP_SEQUENCE + queries.length;
                  queries.push(parseHttpShellQuery(url));
                  return httpShellJsonResponse(
                    { ...v2ShellSnapshot, snapshotSequence: seq },
                    `identities-${queries.length}`,
                  );
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(mismatchRelay).run(state);
              const shellState = yield* startShellState(state, mismatchRelay);

              // First HTTP load & opening subscription used descriptor's omission flags.
              const openingSub = yield* Queue.take(subs.queue);
              expect(openingSub.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
                ...FAMILY_FLAGS,
              });
              expect(queries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);

              // Live config resolves without omissions -> reloads HTTP with omit=false & resubscribes.
              yield* Deferred.succeed(configGate, undefined);
              yield* state.awaitState(mismatchRelay.environmentId, (s) => s.phase === "connected");

              const reloadedSub = yield* Queue.take(subs.queue);
              expect(reloadedSub.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE + 1,
                knownProjectIdentities: "identities-2",
              });
              expect(reloadedSub.input).not.toHaveProperty("omitIdleSubagents");
              expect(reloadedSub.input).not.toHaveProperty("omitOlderSettled");
              expect(queries).toEqual([
                { ...FAMILY_FLAGS, resumeFrom: undefined },
                { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
              ]);

              reloadedSub.send({ kind: "synchronized" });
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);
              yield* TestClock.adjust("500 millis");
              expect(state.storage.shellCache.get(mismatchRelay.environmentId)).toMatchObject({
                snapshotSequence: HTTP_SEQUENCE + 1,
                origin: { ...CURRENT_ORIGIN, snapshotAt: NOW + 1 },
              });
            }),
        ),

        // 6. Platform bearer credential rotation updates prepared.httpAuthorization in-place without reloading or interrupting live stream.
        Story.do(
          "keeps live shell stream uninterrupted across in-place credential rotation",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(rotateBox);
              let httpLoads = 0;
              host.setHttpHandler("/api/orchestration/shell", () =>
                Effect.sync(() => {
                  httpLoads += 1;
                  return httpShellJsonResponse({
                    ...v2ShellSnapshot,
                    snapshotSequence: HTTP_SEQUENCE,
                  });
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              const connId = `bearer:${rotateBox.environmentId}`;
              const makePlatformReg = (token: string) =>
                new BearerConnectionRegistration({
                  target: new BearerConnectionTarget({
                    environmentId: rotateBox.environmentId,
                    label: "Rotate Box",
                    connectionId: connId,
                  }),
                  profile: new BearerConnectionProfile({
                    connectionId: connId,
                    environmentId: rotateBox.environmentId,
                    label: "Rotate Box",
                    httpBaseUrl: host.httpBaseUrl,
                    wsBaseUrl: host.wsBaseUrl,
                  }),
                  credential: new BearerConnectionCredential({ token }),
                });

              yield* state.platform.setPlatformRegistrations([makePlatformReg("token-v1")]);
              yield* state.awaitState(rotateBox.environmentId, (s) => s.phase === "connected");
              const shellState = yield* startShellState(state, rotateBox);

              const sub = yield* Queue.take(subs.queue);
              sub.send({ kind: "synchronized" });
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
              expect(httpLoads).toBe(1);

              // Rotate bearer credential in-place via PlatformConnectionSource -> EnvironmentRegistry.
              yield* state.platform.setPlatformRegistrations([makePlatformReg("token-v2")]);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              const preparedAfter = yield* state.currentPrepared(rotateBox.environmentId);
              expect(preparedAfter?.httpAuthorization).toEqual({
                _tag: "Bearer",
                token: "token-v2",
              });

              // Same stream continues delivering events with zero reloads or resubscriptions.
              sub.send({
                kind: "thread.removed",
                sequence: HTTP_SEQUENCE + 1,
                location: "active",
                threadId: ThreadId.make("no-such-thread"),
              });
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);
              expect(httpLoads).toBe(1);
              expect(subs.all).toHaveLength(1);
            }),
        ),
      );
    },
  );

  it.effect(
    "protects socket-confirmed rows from late deferred HTTP PR link fills and handles pending or stalled early HTTP loads",
    () => {
      const prRaceRelay = Story.Host.define("env-pr-race", {
        label: "PR Race Relay",
        httpBaseUrl: "https://pr-race.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const pendingHttpRelay = Story.Host.define("env-pending-http", {
        label: "Pending HTTP Relay",
        httpBaseUrl: "https://pending-http.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const stalledEmptyRelay = Story.Host.define("env-stalled-empty", {
        label: "Stalled Empty Relay",
        httpBaseUrl: "https://stalled-empty.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });

      const story = Story.make({
        name: "deferred-pr-fill-and-early-http-races",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [prRaceRelay, pendingHttpRelay, stalledEmptyRelay],
        seedStorage: (storage) => {
          storage.shellCache.set(pendingHttpRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          });
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Relay.linkHost(prRaceRelay),
        Story.Relay.linkHost(pendingHttpRelay),
        Story.Relay.linkHost(stalledEmptyRelay),

        // 1. Deferred HTTP PR link-fill race (natural 1ms sleep in decodeShellSnapshotDeferringPullRequests):
        //    socket snapshot confirms rows with pullRequests: [] before deferred HTTP link decode wakes up.
        Story.do(
          "keeps late deferred HTTP PR link fill off rows confirmed by socket snapshot",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(prRaceRelay);
              const httpRow: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                pullRequests: [STALE_PR_LINK],
              };
              const socketRow: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                pullRequests: [],
              };
              let httpLoads = 0;
              host.setHttpHandler("/api/orchestration/shell", () =>
                Effect.sync(() => {
                  httpLoads += 1;
                  return httpShellJsonResponse({
                    ...v2ShellSnapshot,
                    snapshotSequence: HTTP_SEQUENCE,
                    threads: [httpRow],
                  });
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(prRaceRelay).run(state);
              yield* state.registry().setEnabled(prRaceRelay.environmentId, false);
              const shellState = yield* startShellState(state, prRaceRelay);
              yield* state.registry().setEnabled(prRaceRelay.environmentId, true);
              yield* state.awaitState(prRaceRelay.environmentId, (s) => s.phase === "connected");

              // Early HTTP applied httpRow (scheduling the 1ms deferred PR decode) before subscribeShell ran.
              const sub = yield* Queue.take(subs.queue);
              expect(httpLoads).toBe(1);
              expect(sub.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
              sub.send(
                {
                  kind: "snapshot",
                  snapshot: {
                    ...v2ShellSnapshot,
                    snapshotSequence: HTTP_SEQUENCE + 1,
                    threads: [socketRow],
                  },
                },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);

              // Now wake the real deferred loadPullRequests (1ms) and persistence debounce (500ms).
              yield* TestClock.adjust("1 millis");
              yield* TestClock.adjust("500 millis");
              const cached = state.storage.shellCache.get(prRaceRelay.environmentId);
              expect(cached?.snapshotSequence).toBe(HTTP_SEQUENCE + 1);
              expect(cached?.threads[0]?.pullRequests).toEqual([]);
              expect(
                Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).threads[0]
                  ?.pullRequests,
              ).toEqual([]);
            }),
        ),

        // 2. Resumable cache with pending HTTP: WS resumes held rows immediately and ignores late HTTP answer.
        Story.do("resumes held rows immediately over WS while early HTTP is pending", (state) =>
          Effect.gen(function* () {
            const host = state.host(pendingHttpRelay);
            const httpGate = yield* Deferred.make<void>();
            let completedHttp = 0;
            host.setHttpHandler("/api/orchestration/shell", () =>
              Effect.gen(function* () {
                yield* Deferred.await(httpGate);
                completedHttp += 1;
                return httpShellJsonResponse({
                  ...v2ShellSnapshot,
                  snapshotSequence: HTTP_SEQUENCE,
                });
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerRelay(pendingHttpRelay).run(state);
            yield* state.registry().setEnabled(pendingHttpRelay.environmentId, false);
            const shellState = yield* startShellState(state, pendingHttpRelay);
            yield* state.registry().setEnabled(pendingHttpRelay.environmentId, true);
            yield* state.awaitState(pendingHttpRelay.environmentId, (s) => s.phase === "connected");

            const sub = yield* Queue.take(subs.queue);
            expect(sub.input).toMatchObject({
              afterSequence: CACHED_SEQUENCE,
              httpSnapshotFallback: true,
            });
            sub.send(
              {
                kind: "thread.removed",
                sequence: HTTP_SEQUENCE + 1,
                location: "active",
                threadId: ThreadId.make("no-such-thread"),
              },
              { kind: "synchronized" },
            );
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);

            // Releasing late HTTP must not roll back the live cursor.
            yield* Deferred.succeed(httpGate, undefined);
            yield* TestClock.adjust("1 millis");
            expect(completedHttp).toBe(0);
            expect(yield* SubscriptionRef.get(shellState)).toMatchObject({
              status: "live",
              snapshot: Option.some({ snapshotSequence: HTTP_SEQUENCE + 1 }),
            });
          }),
        ),

        // 3. Empty cache with stalled HTTP: after 30ms grace, WS takes full socket snapshot and ignores late HTTP.
        Story.do(
          "falls back to full socket snapshot after 30ms HTTP stall with empty cache",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(stalledEmptyRelay);
              const httpGate = yield* Deferred.make<void>();
              const httpStarted = yield* Deferred.make<void>();
              let completedHttp = 0;
              host.setHttpHandler("/api/orchestration/shell", () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(httpStarted, undefined);
                  yield* Deferred.await(httpGate);
                  completedHttp += 1;
                  return httpShellJsonResponse({
                    ...v2ShellSnapshot,
                    snapshotSequence: HTTP_SEQUENCE,
                  });
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(stalledEmptyRelay).run(state);
              yield* state.registry().setEnabled(stalledEmptyRelay.environmentId, false);
              const shellState = yield* startShellState(state, stalledEmptyRelay);
              yield* state.registry().setEnabled(stalledEmptyRelay.environmentId, true);
              yield* state.awaitState(
                stalledEmptyRelay.environmentId,
                (s) => s.phase === "connected",
              );

              yield* Deferred.await(httpStarted);
              yield* TestClock.adjust("30 millis");
              const sub = yield* Queue.take(subs.queue);
              expect(sub.input).toEqual({
                ...FAMILY_FLAGS,
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              sub.send(
                {
                  kind: "snapshot",
                  snapshot: { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + 1 },
                },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);

              yield* Deferred.succeed(httpGate, undefined);
              yield* TestClock.adjust("1 millis");
              expect(completedHttp).toBe(0);
              expect(host.endpointBehavior().abortedHttpCount).toBeGreaterThanOrEqual(1);
              expect(yield* SubscriptionRef.get(shellState)).toMatchObject({
                status: "live",
                snapshot: Option.some({ snapshotSequence: HTTP_SEQUENCE + 1 }),
              });
            }),
        ),
      );
    },
  );

  it.effect(
    "recovers from stream defects, 30s completion watchdog timeouts, premature EOF, empty synchronized, and snapshot-required fallbacks",
    () => {
      const defectBox = Story.Host.define("env-shell-defect", {
        label: "Defect Box",
        httpBaseUrl: "https://shell-defect.example.test",
        serverVersion: "1.0.0",
      });
      const watchdogBox = Story.Host.define("env-shell-watchdog", {
        label: "Watchdog Box",
        httpBaseUrl: "https://shell-watchdog.example.test",
        serverVersion: "1.0.0",
      });
      const eofBox = Story.Host.define("env-shell-eof", {
        label: "EOF Box",
        httpBaseUrl: "https://shell-eof.example.test",
        serverVersion: "1.0.0",
      });
      const fallbackBox = Story.Host.define("env-shell-fallback", {
        label: "Fallback Box",
        httpBaseUrl: "https://shell-fallback.example.test",
        serverVersion: "1.0.0",
      });

      const story = Story.make({
        name: "shell-defect-watchdog-eof-and-snapshot-required",
        hosts: [defectBox, watchdogBox, eofBox, fallbackBox],
        seedStorage: (storage) => {
          storage.shellCache.set(defectBox.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: RECENT_ORIGIN,
          });
          storage.shellCache.set(watchdogBox.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: 10_000,
            origin: RECENT_ORIGIN,
          });
          storage.shellCache.set(fallbackBox.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: RECENT_ORIGIN,
          });
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Client.registerBearer(defectBox, { bearerToken: "defect-token" }),
        Story.Client.registerBearer(watchdogBox, { bearerToken: "watchdog-token" }),
        Story.Client.registerBearer(eofBox, { bearerToken: "eof-token" }),
        Story.Client.registerBearer(fallbackBox, { bearerToken: "fallback-token" }),
        Story.Client.awaitConnected(defectBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(watchdogBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(eofBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(fallbackBox, { minGeneration: 1 }),

        // 1. Stream defect: sets error, recovers on reconnect and after 250ms backoff without reconnect.
        Story.do("recovers from stream defects on reconnect and after 250ms backoff", (state) =>
          Effect.gen(function* () {
            const host = state.host(defectBox);
            const subs = yield* installShellSubRecorder(host);
            const shellState = yield* startShellState(state, defectBox);

            const first = yield* Queue.take(subs.queue);
            first.send(
              {
                kind: "thread.updated",
                sequence: CACHED_SEQUENCE + 1,
                location: "active",
                thread: { ...v2ThreadShell, status: "completed" },
              },
              { kind: "synchronized" },
            );
            yield* awaitShellState(
              shellState,
              (s) =>
                s.status === "live" &&
                Option.exists(
                  s.snapshot,
                  (snap) =>
                    snap.snapshotSequence === CACHED_SEQUENCE + 1 &&
                    snap.threads[0]?.status === "completed",
                ),
            );

            first.die("shell invariant failed");
            yield* awaitShellState(shellState, (s) =>
              Option.exists(s.error, (err) => err === "Could not synchronize environment data."),
            );

            // Reconnect resumes from cursor CACHED_SEQUENCE + 1 and clears error.
            yield* reconnectAfterDrop(state, defectBox, 2);
            const resumed = yield* Queue.take(subs.queue);
            expect(resumed.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 1 });
            resumed.send(
              {
                kind: "thread.updated",
                sequence: CACHED_SEQUENCE + 2,
                location: "active",
                thread: { ...v2ThreadShell, status: "running" },
              },
              { kind: "synchronized" },
            );
            const running = yield* awaitShellState(
              shellState,
              (s) =>
                s.status === "live" &&
                Option.exists(
                  s.snapshot,
                  (snap) =>
                    snap.snapshotSequence === CACHED_SEQUENCE + 2 &&
                    snap.threads[0]?.status === "running",
                ),
            );
            expect(running.error).toEqual(Option.none());

            // Without reconnect or wakeup, resubscribes on the same session after 250ms backoff.
            resumed.die("second shell defect");
            yield* awaitShellState(shellState, (s) => Option.isSome(s.error));
            yield* TestClock.adjust("250 millis");
            const retried = yield* Queue.take(subs.queue);
            expect(retried.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 2 });
            retried.send({ kind: "synchronized" });
            yield* awaitLiveAt(shellState, CACHED_SEQUENCE + 2);
          }),
        ),

        // 2. 30s completion watchdog: clears to cached + error, drops late synchronized(throughSequence), retries after 250ms,
        //    and post-refusal reload keeps its 30s watchdog.
        Story.do(
          "trips 30s completion watchdog, drops late markers, retries after 250ms, and preserves post-refusal watchdog",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(watchdogBox);
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, watchdogBox);

              const hung = yield* Queue.take(subs.queue);
              expect(hung.input).toMatchObject({ afterSequence: 10_000 });
              expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");

              yield* TestClock.adjust("30 seconds");
              const timedOut = yield* SubscriptionRef.get(shellState);
              expect(timedOut.status).toBe("cached");
              expect(Option.isSome(timedOut.error)).toBe(true);

              // Late synchronized(throughSequence) from timed-out attempt during backoff is dropped.
              hung.send({ kind: "synchronized", throughSequence: 10_900 });
              yield* TestClock.adjust("100 millis");
              const stillBackedOff = yield* SubscriptionRef.get(shellState);
              expect(stillBackedOff.status).toBe("cached");
              expect(Option.getOrThrow(stillBackedOff.snapshot).snapshotSequence).toBe(10_000);

              // Remaining 150ms triggers automatic retry and reaches live.
              yield* TestClock.adjust("150 millis");
              const retrySub = yield* Queue.take(subs.queue);
              retrySub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 10_400 } },
                { kind: "synchronized" },
              );
              const live = yield* awaitLiveAt(shellState, 10_400);
              expect(live.error).toEqual(Option.none());

              // Reconnect + snapshot-required -> replacement subscription without afterSequence still enforces 30s watchdog.
              yield* reconnectAfterDrop(state, watchdogBox, 2);
              const refusedSub = yield* Queue.take(subs.queue);
              expect(refusedSub.input).toMatchObject({
                afterSequence: 10_400,
                httpSnapshotFallback: true,
              });
              refusedSub.send({ kind: "snapshot-required" });
              const hungReplacement = yield* Queue.take(subs.queue);
              expect(hungReplacement.input).not.toHaveProperty("afterSequence");

              yield* TestClock.adjust("30 seconds");
              const replacementTimedOut = yield* SubscriptionRef.get(shellState);
              expect(replacementTimedOut.status).toBe("cached");
              expect(Option.isSome(replacementTimedOut.error)).toBe(true);
            }),
        ),

        // 3. Clean EOF before synchronized retries after 250ms; synchronized with no snapshot immediately reloads.
        Story.do("recovers from premature clean EOF and synchronized without snapshot", (state) =>
          Effect.gen(function* () {
            const host = state.host(eofBox);
            const subs = yield* installShellSubRecorder(host, (sub, index) =>
              Effect.sync(() => {
                if (index === 0) {
                  sub.endClean();
                } else if (index === 1) {
                  sub.send({ kind: "synchronized" });
                } else {
                  sub.send(
                    { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 21 } },
                    { kind: "synchronized" },
                  );
                }
              }),
            );
            const shellState = yield* startShellState(state, eofBox);

            // Attempt 1 clean EOF -> retries after 250ms.
            yield* Queue.take(subs.queue);
            yield* TestClock.adjust("250 millis");
            // Attempt 2 empty synchronized -> immediately reloads into attempt 3.
            yield* Queue.take(subs.queue);
            yield* Queue.take(subs.queue);
            yield* awaitLiveAt(shellState, 21);
          }),
        ),

        // 4. snapshot-required HTTP fallback (cold & warm) + same-batch [snapshot-required, synchronized(throughSequence)].
        Story.do(
          "reloads over HTTP on cold/warm snapshot-required and ignores trailing synchronized in same batch",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(fallbackBox);
              let httpLoads = 0;
              let holdGate: Deferred.Deferred<void> | null = null;
              let httpStarted: Deferred.Deferred<void> | null = null;
              host.setHttpHandler("/api/orchestration/shell", () =>
                Effect.gen(function* () {
                  if (httpStarted !== null) yield* Deferred.succeed(httpStarted, undefined);
                  if (holdGate !== null) yield* Deferred.await(holdGate);
                  const seq = HTTP_SEQUENCE + httpLoads;
                  httpLoads += 1;
                  return httpShellJsonResponse(
                    { ...v2ShellSnapshot, snapshotSequence: seq },
                    `identities-${httpLoads}`,
                  );
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, fallbackBox);

              // Cold resume refused -> HTTP fallback without httpSnapshotFallback.
              const coldResume = yield* Queue.take(subs.queue);
              expect(coldResume.input).toMatchObject({
                afterSequence: CACHED_SEQUENCE,
                httpSnapshotFallback: true,
              });
              expect(httpLoads).toBe(0);
              coldResume.send({ kind: "snapshot-required" });

              const coldReload = yield* Queue.take(subs.queue);
              expect(coldReload.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
              });
              expect(coldReload.input).not.toHaveProperty("httpSnapshotFallback");
              expect(httpLoads).toBe(1);
              coldReload.send({ kind: "synchronized" });
              expect((yield* awaitLiveAt(shellState, HTTP_SEQUENCE)).generation).toBeGreaterThan(0);

              // Warm reconnect refused with same-batch [snapshot-required, synchronized(throughSequence: 10_900)].
              holdGate = yield* Deferred.make<void>();
              httpStarted = yield* Deferred.make<void>();
              yield* reconnectAfterDrop(state, fallbackBox, 2);
              const warmResume = yield* Queue.take(subs.queue);
              expect(warmResume.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                httpSnapshotFallback: true,
              });
              expect(httpLoads).toBe(1);
              warmResume.send(
                { kind: "snapshot-required" },
                { kind: "synchronized", throughSequence: 10_900 },
              );
              yield* Deferred.await(httpStarted);
              const whileReloading = yield* SubscriptionRef.get(shellState);
              expect(whileReloading.status).toBe("synchronizing");
              expect(Option.getOrThrow(whileReloading.snapshot).snapshotSequence).toBe(
                HTTP_SEQUENCE,
              );

              yield* Deferred.succeed(holdGate, undefined);
              const warmReload = yield* Queue.take(subs.queue);
              expect(warmReload.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE + 1,
                knownProjectIdentities: "identities-2",
              });
              expect(warmReload.input).not.toHaveProperty("httpSnapshotFallback");
              expect(httpLoads).toBe(2);
              warmReload.send({ kind: "synchronized" });
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);
            }),
        ),
      );
    },
  );

  it.effect(
    "buffers opening-session shell items until initialConfig validates environmentId and flags, and preserves promoted relay subscriptions",
    () => {
      const wrongEnvBox = Story.Host.define("env-open-wrong", {
        label: "Wrong Env Box",
        httpBaseUrl: "https://open-wrong.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const preMismatchRelay = Story.Host.define("env-open-premismatch", {
        label: "Pre Mismatch Relay",
        httpBaseUrl: "https://open-premismatch.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: false, shellOlderSettled: false },
      });
      const lateMismatchBox = Story.Host.define("env-open-latemismatch", {
        label: "Late Mismatch Box",
        httpBaseUrl: "https://open-latemismatch.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: false, shellOlderSettled: false },
      });
      const cancelledBox = Story.Host.define("env-open-cancelled", {
        label: "Cancelled Box",
        httpBaseUrl: "https://open-cancelled.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const promotedRelay = Story.Host.define("env-open-promoted-relay", {
        label: "Promoted Relay",
        httpBaseUrl: "https://open-promoted-relay.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });

      const story = Story.make({
        name: "opening-session-buffering-and-relay-promotion",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [wrongEnvBox, preMismatchRelay, lateMismatchBox, cancelledBox, promotedRelay],
      });

      return story(
        Story.Relay.linkHost(preMismatchRelay),
        Story.Relay.linkHost(promotedRelay),

        // 1. Wrong environmentId on opening session discards buffered snapshot & never publishes or caches.
        Story.do("discards buffered opening-session snapshot on environmentId mismatch", (state) =>
          Effect.gen(function* () {
            const host = state.host(wrongEnvBox);
            const configGate = yield* Deferred.make<void>();
            const wrongConfig: ServerConfigType = {
              ...host.serverConfig,
              environment: {
                ...host.descriptor,
                environmentId: EnvironmentId.make("environment-other"),
              },
            };
            host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
              Deferred.await(configGate).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    socket.sendChunk(request.id, [
                      { version: 1, type: "snapshot", config: encodeServerConfig(wrongConfig) },
                    ]);
                  }),
                ),
              ),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerBearer(wrongEnvBox, { bearerToken: "open-1" }).run(state);
            const shellState = yield* startShellState(state, wrongEnvBox);

            const openingSub = yield* Queue.take(subs.queue);
            expect(openingSub.input).toEqual({
              ...FAMILY_FLAGS,
              ...SHELL_WIRE_FLAGS,
              requestCompletionMarker: true,
            });
            openingSub.send(
              { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 99 } },
              { kind: "synchronized" },
            );
            yield* TestClock.adjust("1 millis");
            expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());

            yield* Deferred.succeed(configGate, undefined);
            yield* state.awaitState(wrongEnvBox.environmentId, (s) => s.phase === "blocked");
            yield* TestClock.adjust("500 millis");
            expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());
            expect(state.storage.shellCache.has(wrongEnvBox.environmentId)).toBe(false);
          }),
        ),

        // 2. Relay descriptor/config mismatch resolved while awaitEarlyLoad is suspended uses live flags directly.
        Story.do(
          "uses live flags when relay descriptor/config mismatch resolves during suspended early HTTP load",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(preMismatchRelay);
              const configGate = yield* Deferred.make<void>();
              const httpGate = yield* Deferred.make<void>();
              const httpStarted = yield* Deferred.make<void>();
              host.setDeferInitialConfig(configGate);
              host.setHttpHandler("/api/orchestration/shell", () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(httpStarted, undefined);
                  yield* Deferred.await(httpGate);
                  return new Response("unavailable", { status: 503 });
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(preMismatchRelay).run(state);
              const shellState = yield* startShellState(state, preMismatchRelay);

              yield* Deferred.await(httpStarted);
              // Live config resolves without omissions while awaitEarlyLoad is still suspended on HTTP.
              yield* Deferred.succeed(configGate, undefined);
              yield* state.awaitState(
                preMismatchRelay.environmentId,
                (s) => s.phase === "connected",
              );
              yield* Deferred.succeed(httpGate, undefined);

              const liveSub = yield* Queue.take(subs.queue);
              expect(liveSub.input).toEqual({
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              liveSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 42 } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 42);
            }),
        ),

        // 3. Direct opening-session descriptor/config mismatch resolved after registration discards stale items and reloads.
        Story.do(
          "discards buffered opening items and reloads with live flags on late omission mismatch",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(lateMismatchBox);
              const configGate = yield* Deferred.make<void>();
              host.setDeferInitialConfig(configGate);
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerBearer(lateMismatchBox, { bearerToken: "open-3" }).run(
                state,
              );
              const shellState = yield* startShellState(state, lateMismatchBox);

              const firstSub = yield* Queue.take(subs.queue);
              expect(firstSub.input).toEqual({
                ...FAMILY_FLAGS,
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              firstSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 55 } },
                { kind: "synchronized" },
              );
              yield* TestClock.adjust("1 millis");
              expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());

              yield* Deferred.succeed(configGate, undefined);
              yield* state.awaitState(
                lateMismatchBox.environmentId,
                (s) => s.phase === "connected",
              );
              const reloadedSub = yield* Queue.take(subs.queue);
              expect(reloadedSub.input).toEqual({
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              reloadedSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 56 } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 56);
            }),
        ),

        // 4. Cancelled opening session whose initialConfig never settles does not block replacement;
        //    session promotion does not demote already-live shell back to synchronizing.
        Story.do(
          "recovers after cancelled opening session and never demotes live shell on promotion",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(cancelledBox);
              const neverConfig = yield* Deferred.make<void>();
              host.setDeferInitialConfig(neverConfig);
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerBearer(cancelledBox, { bearerToken: "open-4" }).run(
                state,
              );
              const shellState = yield* startShellState(state, cancelledBox);

              const cancelledSub = yield* Queue.take(subs.queue);
              cancelledSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 77 } },
                { kind: "synchronized" },
              );
              yield* TestClock.adjust("1 millis");
              expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());

              // Cancel opening attempt #1 by dropping socket and letting attempt #2 hold initialConfig briefly.
              const promoGate = yield* Deferred.make<void>();
              host.setDeferInitialConfig(promoGate);
              host.dropSockets({ code: 1012 });
              yield* state.awaitState(cancelledBox.environmentId, (s) => s.phase === "backoff");
              yield* TestClock.adjust("3 seconds");

              const replacementSub = yield* Queue.take(subs.queue);
              replacementSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 78 } },
                { kind: "synchronized" },
              );
              const statusesAfterLive: Array<EnvironmentShellState["status"]> = [];
              const watchFiber = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.runForEach((s) =>
                  Effect.sync(() => {
                    if (Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 78)) {
                      statusesAfterLive.push(s.status);
                    }
                  }),
                ),
                Effect.forkScoped({ startImmediately: true }),
              );

              yield* Deferred.succeed(promoGate, undefined);
              yield* awaitLiveAt(shellState, 78);
              yield* state.awaitState(cancelledBox.environmentId, (s) => s.phase === "connected");
              yield* TestClock.adjust("1 millis");
              yield* Fiber.interrupt(watchFiber);
              expect(statusesAfterLive.length).toBeGreaterThanOrEqual(1);
              expect(statusesAfterLive.every((status) => status === "live")).toBe(true);
              expect((yield* SubscriptionRef.get(shellState)).status).toBe("live");
            }),
        ),

        // 5. Promoted session on relay route survives prepared descriptor refresh without dropping active subscribeShell.
        Story.do(
          "preserves active subscribeShell across prepared descriptor refresh on promoted relay session",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(promotedRelay);
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(promotedRelay).run(state);
              yield* state.awaitState(promotedRelay.environmentId, (s) => s.phase === "connected");
              const shellState = yield* startShellState(state, promotedRelay);

              const activeSub = yield* Queue.take(subs.queue);
              // Refresh prepared with a new descriptor object reference while subscribeShell awaits snapshot.
              yield* state.registry().run(
                promotedRelay.environmentId,
                Effect.gen(function* () {
                  const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  const current = Option.getOrThrow(yield* SubscriptionRef.get(sup.prepared));
                  yield* SubscriptionRef.set(
                    sup.prepared,
                    Option.some({
                      ...current,
                      ...(current.descriptor === undefined
                        ? {}
                        : { descriptor: { ...current.descriptor } }),
                    }),
                  );
                }),
              );
              yield* TestClock.adjust("1 millis");
              activeSub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 33 } },
                { kind: "synchronized" },
              );
              yield* awaitLiveAt(shellState, 33);
              expect(subs.all).toHaveLength(1);
            }),
        ),
      );
    },
  );

  it.effect(
    "enforces synchronized throughSequence cursor discipline across happy paths, enrichment, rewinds, defects, wakeups, disconnects, and wrong-env openings",
    () => {
      const happyRelay = Story.Host.define("env-through-happy", {
        label: "Through Happy Relay",
        httpBaseUrl: "https://through-happy.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const partialBox = Story.Host.define("env-through-partial", {
        label: "Through Partial",
        httpBaseUrl: "https://through-partial.example.test",
        serverVersion: "1.0.0",
      });
      const wakeupBox = Story.Host.define("env-through-wakeup", {
        label: "Through Wakeup",
        httpBaseUrl: "https://through-wakeup.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const disconnectBox = Story.Host.define("env-through-disconnect", {
        label: "Through Disconnect",
        httpBaseUrl: "https://through-disconnect.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const wrongEnvCachedBox = Story.Host.define("env-through-wrongenv", {
        label: "Through WrongEnv",
        httpBaseUrl: "https://through-wrongenv.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });

      const familyOrigin: Persistence.ShellCacheOrigin = { ...RECENT_ORIGIN, ...FAMILY_FLAGS };

      const story = Story.make({
        name: "synchronized-through-sequence-discipline",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [happyRelay, partialBox, wakeupBox, disconnectBox, wrongEnvCachedBox],
        seedStorage: (storage) => {
          for (const [hostRef, origin] of [
            [happyRelay, familyOrigin],
            [partialBox, RECENT_ORIGIN],
            [wakeupBox, familyOrigin],
            [disconnectBox, familyOrigin],
            [wrongEnvCachedBox, familyOrigin],
          ] as const) {
            storage.shellCache.set(hostRef.environmentId, {
              ...v2ShellSnapshot,
              snapshotSequence: 10_000,
              origin,
            });
          }
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Relay.linkHost(happyRelay),

        // Phase 1: Happy path cursor advancement, reference reuse, 0 disk writes, enrichment, bundled deltas, no regression, authoritative snapshot precedence.
        Story.do(
          "verifies throughSequence advancement, reference preservation, enrichment immunity, and no regression",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(happyRelay);
              const httpQueries: Array<RecordedHttpShellQuery> = [];
              host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
                Effect.sync(() => {
                  httpQueries.push(parseHttpShellQuery(url));
                  return Response.json({ resumable: true });
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(happyRelay).run(state);
              yield* state.registry().setEnabled(happyRelay.environmentId, false);
              const shellState = yield* startShellState(state, happyRelay);
              yield* state.registry().setEnabled(happyRelay.environmentId, true);
              yield* state.awaitState(happyRelay.environmentId, (s) => s.phase === "connected");

              const first = yield* Queue.take(subs.queue);
              expect(first.input).toMatchObject({
                afterSequence: 10_000,
                httpSnapshotFallback: true,
                requestCompletionMarker: true,
              });
              if (httpQueries.length > 0) {
                expect(httpQueries[0]).toEqual({ ...FAMILY_FLAGS, resumeFrom: 10_000 });
              }

              const initialSnapshot = Option.getOrThrow(
                (yield* SubscriptionRef.get(shellState)).snapshot,
              );
              expect(initialSnapshot.snapshotSequence).toBe(10_000);

              // Enrichment before synchronized must not advance cursor.
              first.send({
                kind: "snapshot",
                snapshot: {
                  ...initialSnapshot,
                  snapshotSequence: 10_900,
                  projects: initialSnapshot.projects.map((p) => ({ ...p })),
                  threads: [],
                  archivedThreads: [],
                },
                resolvedRepositoryIdentityRoots: initialSnapshot.projects.map(
                  (p) => p.workspaceRoot,
                ),
              });
              yield* TestClock.adjust("1 millis");
              const afterEnrichment = yield* SubscriptionRef.get(shellState);
              expect(afterEnrichment.status).toBe("synchronizing");
              expect(Option.getOrThrow(afterEnrichment.snapshot).snapshotSequence).toBe(10_000);

              // Filtered replay completion marker advances cursor to 10_900 without reallocating row arrays or saving to disk.
              const savesBefore = state.storage.counters.shellSaves;
              first.send({ kind: "synchronized", throughSequence: 10_900 });
              const syncedSnapshot = Option.getOrThrow(
                (yield* awaitLiveAt(shellState, 10_900)).snapshot,
              );
              expect(syncedSnapshot.projects).toBe(initialSnapshot.projects);
              expect(syncedSnapshot.threads).toBe(initialSnapshot.threads);
              expect(syncedSnapshot.archivedThreads).toBe(initialSnapshot.archivedThreads);

              yield* TestClock.adjust("10 seconds");
              expect(state.storage.counters.shellSaves).toBe(savesBefore);

              // Live enrichment after synchronized must not advance cursor either.
              first.send({
                kind: "snapshot",
                snapshot: {
                  ...syncedSnapshot,
                  snapshotSequence: 11_500,
                  projects: syncedSnapshot.projects.map((p) => ({ ...p })),
                  threads: [],
                  archivedThreads: [],
                },
                resolvedRepositoryIdentityRoots: syncedSnapshot.projects.map(
                  (p) => p.workspaceRoot,
                ),
              });
              yield* TestClock.adjust("1 millis");
              expect(
                Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)
                  .snapshotSequence,
              ).toBe(10_900);

              // Reconnect uses advanced 10_900 cursor for WS afterSequence (and any early HTTP resumeFrom).
              const queriesBeforeReconnect = httpQueries.length;
              yield* reconnectAfterDrop(state, happyRelay, 2);
              const second = yield* Queue.take(subs.queue);
              expect(second.input).toMatchObject({
                afterSequence: 10_900,
                httpSnapshotFallback: true,
              });
              if (httpQueries.length > queriesBeforeReconnect) {
                expect(httpQueries.at(-1)).toEqual({ ...FAMILY_FLAGS, resumeFrom: 10_900 });
              }

              // Bundled single-chunk replay applies delta before advancing to throughSequence.
              second.send(
                {
                  kind: "thread.updated",
                  sequence: 10_950,
                  location: "active",
                  thread: { ...v2ThreadShell, title: "Updated during replay" },
                },
                { kind: "synchronized", throughSequence: 11_001 },
              );
              const bundledSnapshot = Option.getOrThrow(
                (yield* awaitLiveAt(shellState, 11_001)).snapshot,
              );
              expect(bundledSnapshot.threads[0]?.title).toBe("Updated during replay");

              // Lower throughSequence never regresses cursor or allocates a new snapshot object.
              yield* reconnectAfterDrop(state, happyRelay, 3);
              const third = yield* Queue.take(subs.queue);
              expect(third.input).toMatchObject({ afterSequence: 11_001 });
              third.send({ kind: "synchronized", throughSequence: 10_500 });
              expect(Option.getOrThrow((yield* awaitLiveAt(shellState, 11_001)).snapshot)).toBe(
                bundledSnapshot,
              );

              // Omitted throughSequence keeps held cursor & exact snapshot object reference.
              yield* reconnectAfterDrop(state, happyRelay, 4);
              const fourth = yield* Queue.take(subs.queue);
              expect(fourth.input).toMatchObject({ afterSequence: 11_001 });
              fourth.send({ kind: "synchronized" });
              expect(Option.getOrThrow((yield* awaitLiveAt(shellState, 11_001)).snapshot)).toBe(
                bundledSnapshot,
              );

              // Midstream authoritative snapshot + older marker keeps snapshot's cursor & rows; stale delta ignored, live delta applies.
              yield* reconnectAfterDrop(state, happyRelay, 5);
              const fifth = yield* Queue.take(subs.queue);
              expect(fifth.input).toMatchObject({ afterSequence: 11_001 });
              fifth.send({
                kind: "snapshot",
                snapshot: {
                  ...bundledSnapshot,
                  snapshotSequence: 11_500,
                  threads: [{ ...v2ThreadShell, title: "Midstream snapshot" }],
                },
              });
              yield* awaitShellState(shellState, (s) =>
                Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 11_500),
              );
              fifth.send({ kind: "synchronized", throughSequence: 11_200 });
              const afterMidstream = yield* awaitLiveAt(shellState, 11_500);
              expect(Option.getOrThrow(afterMidstream.snapshot).threads[0]?.title).toBe(
                "Midstream snapshot",
              );
              fifth.send(
                {
                  kind: "thread.updated",
                  sequence: 11_400,
                  location: "active",
                  thread: { ...v2ThreadShell, title: "Stale delta" },
                },
                {
                  kind: "thread.updated",
                  sequence: 11_501,
                  location: "active",
                  thread: { ...v2ThreadShell, title: "Live after midstream" },
                },
              );
              const afterLive = yield* awaitLiveAt(shellState, 11_501);
              expect(Option.getOrThrow(afterLive.snapshot).threads[0]?.title).toBe(
                "Live after midstream",
              );

              // Bundled authoritative snapshot + higher throughSequence keeps the authoritative snapshot's cursor.
              yield* reconnectAfterDrop(state, happyRelay, 6);
              const sixth = yield* Queue.take(subs.queue);
              expect(sixth.input).toMatchObject({ afterSequence: 11_501 });
              sixth.send(
                {
                  kind: "snapshot",
                  snapshot: {
                    ...bundledSnapshot,
                    snapshotSequence: 11_700,
                    threads: [{ ...v2ThreadShell, title: "Authoritative rewind" }],
                  },
                },
                { kind: "synchronized", throughSequence: 11_900 },
              );
              const afterAuthoritative = yield* awaitLiveAt(shellState, 11_700);
              expect(Option.getOrThrow(afterAuthoritative.snapshot).threads[0]?.title).toBe(
                "Authoritative rewind",
              );
            }),
        ),

        // Phase 2: Partial replay + defect advances only to applied delta, never certifying undelivered rows.
        Story.Client.registerBearer(partialBox, { bearerToken: "partial-token" }),
        Story.Client.awaitConnected(partialBox, { minGeneration: 1 }),
        Story.do("partial replay + defect stops at applied delta", (state) =>
          Effect.gen(function* () {
            const host = state.host(partialBox);
            const subs = yield* installShellSubRecorder(host);
            const shellState = yield* startShellState(state, partialBox);

            const partial = yield* Queue.take(subs.queue);
            expect(partial.input).toMatchObject({ afterSequence: 10_000 });
            partial.send({
              kind: "thread.updated",
              sequence: 10_100,
              location: "active",
              thread: { ...v2ThreadShell, title: "Partial" },
            });
            yield* awaitShellState(shellState, (s) =>
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 10_100),
            );
            partial.die("replay failed mid-stream");
            yield* awaitShellState(shellState, (s) => Option.isSome(s.error));
            expect(
              Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).snapshotSequence,
            ).toBe(10_100);

            yield* TestClock.adjust("250 millis");
            const retry = yield* Queue.take(subs.queue);
            expect(retry.input).toMatchObject({
              afterSequence: 10_100,
              httpSnapshotFallback: true,
            });
            retry.send({ kind: "synchronized" });
            yield* awaitLiveAt(shellState, 10_100);
          }),
        ),

        // Phase 3: Stale same-session attempt buffered before application-active wakeup replacement drops old throughSequence.
        Story.do(
          "drops buffered stale same-session attempt throughSequence after application-active wakeup",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(wakeupBox);
              const configGate = yield* Deferred.make<void>();
              host.setDeferInitialConfig(configGate);
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerBearer(wakeupBox, { bearerToken: "wakeup-token" }).run(
                state,
              );
              const shellState = yield* startShellState(state, wakeupBox);

              // Attempt 1 receives synchronized(12_900) BEFORE application-active, buffered on openingSession.
              const oldAttempt = yield* Queue.take(subs.queue);
              expect(oldAttempt.input).toMatchObject({ afterSequence: 10_000 });
              oldAttempt.send({ kind: "synchronized", throughSequence: 12_900 });
              yield* TestClock.adjust("1 millis");
              expect(
                Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)
                  .snapshotSequence,
              ).toBe(10_000);

              const recorded = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.map((s) => ({
                  status: s.status,
                  sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
                })),
                Stream.takeUntil((e) => e.status === "live" && e.sequence === 10_200),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );

              // Emit application-active wakeup -> forces a fresh subscribeShell attempt on the SAME session.
              yield* state.platform.emitWakeup("application-active");
              const newAttempt = yield* Queue.take(subs.queue);
              expect(newAttempt.socket).toBe(oldAttempt.socket);
              expect(newAttempt.request.id).not.toBe(oldAttempt.request.id);
              expect(newAttempt.input).toMatchObject({ afterSequence: 10_000 });

              // Promote session and commit 10_200 on newAttempt; oldAttempt's buffered 12_900 must never land.
              yield* Deferred.succeed(configGate, undefined);
              yield* state.awaitState(wakeupBox.environmentId, (s) => s.phase === "connected");
              newAttempt.send({ kind: "synchronized", throughSequence: 10_200 });
              const history = Array.from(yield* Fiber.join(recorded));
              expect(history.some((e) => e.sequence === 12_900)).toBe(false);
              expect(
                Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)
                  .snapshotSequence,
              ).toBe(10_200);
            }),
        ),

        // Phase 4: Disconnected buffered opening-session completion never sets live or advances cursor.
        Story.do("drops buffered opening-session completion after disconnect", (state) =>
          Effect.gen(function* () {
            const host = state.host(disconnectBox);
            const configGate = yield* Deferred.make<void>();
            host.setDeferInitialConfig(configGate);
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerBearer(disconnectBox, { bearerToken: "disc-token" }).run(
              state,
            );
            const shellState = yield* startShellState(state, disconnectBox);

            const openingSub = yield* Queue.take(subs.queue);
            expect(openingSub.input).toMatchObject({ afterSequence: 10_000 });
            openingSub.send({ kind: "synchronized", throughSequence: 10_900 });
            yield* TestClock.adjust("1 millis");

            const recorded = yield* SubscriptionRef.changes(shellState).pipe(
              Stream.map((s) => ({
                status: s.status,
                sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
              })),
              Stream.takeUntil((e) => e.status === "live" && e.sequence === 10_300),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );

            // Disconnect before initialConfig settles, then resolve stale gate.
            host.dropSockets({ code: 1012 });
            yield* awaitShellState(shellState, (s) => s.status === "cached");
            yield* Deferred.succeed(configGate, undefined);
            yield* TestClock.adjust("1 millis");
            const whileDisconnected = yield* SubscriptionRef.get(shellState);
            expect(whileDisconnected.status).toBe("cached");
            expect(Option.getOrThrow(whileDisconnected.snapshot).snapshotSequence).toBe(10_000);

            // Reconnect cleanly and commit 10_300.
            host.setDeferInitialConfig(null);
            yield* TestClock.adjust("3 seconds");
            yield* state.awaitState(disconnectBox.environmentId, (s) => s.phase === "connected");
            const afterReconnect = yield* Queue.take(subs.queue);
            expect(afterReconnect.input).toMatchObject({ afterSequence: 10_000 });
            afterReconnect.send({ kind: "synchronized", throughSequence: 10_300 });

            const history = Array.from(yield* Fiber.join(recorded));
            expect(history.some((e) => e.sequence === 10_900)).toBe(false);
            expect(history.slice(0, -1).some((e) => e.status === "live")).toBe(false);
          }),
        ),

        // Phase 5: Wrong-environment opening session cannot advance cached rows.
        Story.do("prevents wrong-environment opening session from advancing cached rows", (state) =>
          Effect.gen(function* () {
            const host = state.host(wrongEnvCachedBox);
            const wrongGate = yield* Deferred.make<void>();
            let sendWrong = true;
            const wrongConfig: ServerConfigType = {
              ...host.serverConfig,
              environment: {
                ...host.descriptor,
                environmentId: EnvironmentId.make("environment-other"),
              },
            };
            host.setRpcHandler(WS_METHODS.subscribeServerConfig, ({ socket, request }) =>
              Effect.gen(function* () {
                if (sendWrong) {
                  yield* Deferred.await(wrongGate);
                  socket.sendChunk(request.id, [
                    { version: 1, type: "snapshot", config: encodeServerConfig(wrongConfig) },
                  ]);
                  return;
                }
                socket.sendChunk(request.id, [
                  {
                    version: 1,
                    type: "snapshot",
                    config: encodeServerConfig(host.serverConfig),
                  },
                ]);
              }),
            );
            const subs = yield* installShellSubRecorder(host);
            yield* Story.Client.registerBearer(wrongEnvCachedBox, {
              bearerToken: "wrong-cached-token",
            }).run(state);
            const shellState = yield* startShellState(state, wrongEnvCachedBox);

            const wrongSub = yield* Queue.take(subs.queue);
            expect(wrongSub.input).toMatchObject({ afterSequence: 10_000 });
            wrongSub.send({ kind: "synchronized", throughSequence: 10_900 });
            yield* TestClock.adjust("1 millis");

            const recorded = yield* SubscriptionRef.changes(shellState).pipe(
              Stream.map((s) => ({
                status: s.status,
                sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
              })),
              Stream.takeUntil((e) => e.status === "live" && e.sequence === 10_300),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );

            yield* Deferred.succeed(wrongGate, undefined);
            yield* state.awaitState(wrongEnvCachedBox.environmentId, (s) => s.phase === "blocked");

            // Now serve valid config and retry -> must resume from 10_000 and commit 10_300.
            sendWrong = false;
            yield* state.registry().retryNow(wrongEnvCachedBox.environmentId);
            yield* state.awaitState(
              wrongEnvCachedBox.environmentId,
              (s) => s.phase === "connected",
            );
            const validSub = yield* Queue.take(subs.queue);
            expect(validSub.input).toMatchObject({ afterSequence: 10_000 });
            validSub.send({ kind: "synchronized", throughSequence: 10_300 });

            const history = Array.from(yield* Fiber.join(recorded));
            expect(history.some((e) => e.sequence === 10_900)).toBe(false);
            expect(
              Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).snapshotSequence,
            ).toBe(10_300);
          }),
        ),
      );
    },
  );

  it.effect(
    "reloads a full HTTP snapshot on missing active thread.patched while ignoring stale patches and invalidating same-chunk batches",
    () => {
      const livePatchBox = Story.Host.define("env-missing-patch-live", {
        label: "Missing Patch Live",
        httpBaseUrl: "https://missing-patch-live.example.test",
        serverVersion: "1.0.0",
      });
      const sameChunkRelay = Story.Host.define("env-missing-patch-chunk", {
        label: "Missing Patch Chunk",
        httpBaseUrl: "https://missing-patch-chunk.example.test",
        serverVersion: "1.0.0",
        capabilities: FAMILY_CAPABILITIES,
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });

      const story = Story.make({
        name: "missing-active-thread-patch-invalidation",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [livePatchBox, sameChunkRelay],
        seedStorage: (storage) => {
          storage.shellCache.set(livePatchBox.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: RECENT_ORIGIN,
          });
          storage.shellCache.set(sameChunkRelay.environmentId, {
            ...v2ShellSnapshot,
            snapshotSequence: 10_000,
            origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          });
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Relay.linkHost(sameChunkRelay),
        Story.Client.registerBearer(livePatchBox, { bearerToken: "patch-token" }),
        Story.Client.awaitConnected(livePatchBox, { minGeneration: 1 }),

        // Phase 1: Stale patch (<= cursor) for absent thread ignored; live patch for absent active thread forces full HTTP reload.
        Story.do(
          "ignores stale patch for absent thread and forces full HTTP reload on live missing active patch",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(livePatchBox);
              const httpQueries: Array<RecordedHttpShellQuery> = [];
              host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
                Effect.sync(() => {
                  httpQueries.push(parseHttpShellQuery(url));
                  return httpShellJsonResponse(
                    { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                    `identities-${httpQueries.length}`,
                  );
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              const shellState = yield* startShellState(state, livePatchBox);
              const missingId = ThreadId.make("thread-missing");

              const initial = yield* Queue.take(subs.queue);
              expect(initial.input).toMatchObject({
                afterSequence: CACHED_SEQUENCE,
                ...SHELL_WIRE_FLAGS,
              });
              initial.send({ kind: "synchronized" });
              yield* awaitLiveAt(shellState, CACHED_SEQUENCE);
              expect(httpQueries).toHaveLength(0);

              // Stale patch (<= cursor) for absent thread does not reload; valid patch applies.
              initial.send(
                {
                  kind: "thread.patched",
                  sequence: CACHED_SEQUENCE,
                  location: "active",
                  threadId: missingId,
                  patch: { title: "Stale ghost" },
                },
                {
                  kind: "thread.patched",
                  sequence: CACHED_SEQUENCE + 1,
                  location: "active",
                  threadId: v2ThreadShell.id,
                  patch: { title: "Patched title" },
                },
              );
              const patchedState = yield* awaitLiveAt(shellState, CACHED_SEQUENCE + 1);
              expect(Option.getOrThrow(patchedState.snapshot).threads[0]?.title).toBe(
                "Patched title",
              );
              expect(httpQueries).toHaveLength(0);
              expect(subs.all).toHaveLength(1);

              // Live patch for absent active thread stops cursor advancement and forces full HTTP reload.
              initial.send(
                {
                  kind: "thread.patched",
                  sequence: CACHED_SEQUENCE + 2,
                  location: "active",
                  threadId: missingId,
                  patch: { title: "Missing target" },
                },
                { kind: "cursor", sequence: CACHED_SEQUENCE + 3 },
              );
              const reloaded = yield* Queue.take(subs.queue);
              expect(reloaded.input).toEqual({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              expect(httpQueries).toEqual([
                { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
              ]);
              reloaded.send({ kind: "synchronized" });
              const recovered = yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
              expect(recovered.generation).toBeGreaterThan(patchedState.generation);
            }),
        ),

        // Phase 2: Same-chunk [validDelta, missingPatch, synchronized(throughSequence)] invalidates entire batch before commit.
        Story.do(
          "invalidates same-chunk missing thread.patched batch before trailing synchronized can advance cursor",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(sameChunkRelay);
              const reloadGate = yield* Deferred.make<void>();
              const reloadStarted = yield* Deferred.make<void>();
              const reloadQueries: Array<RecordedHttpShellQuery> = [];
              host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
                Effect.gen(function* () {
                  const query = parseHttpShellQuery(url);
                  if (query.resumeFrom !== undefined) {
                    return Response.json({ resumable: true });
                  }
                  reloadQueries.push(query);
                  yield* Deferred.succeed(reloadStarted, undefined);
                  yield* Deferred.await(reloadGate);
                  return httpShellJsonResponse(
                    { ...v2ShellSnapshot, snapshotSequence: 12_000 },
                    "identities-reload",
                  );
                }),
              );
              const subs = yield* installShellSubRecorder(host);
              yield* Story.Client.registerRelay(sameChunkRelay).run(state);
              const shellState = yield* startShellState(state, sameChunkRelay);
              yield* state.awaitState(sameChunkRelay.environmentId, (s) => s.phase === "connected");

              const initial = yield* Queue.take(subs.queue);
              expect(initial.input).toMatchObject({
                afterSequence: 10_000,
                httpSnapshotFallback: true,
                ...SHELL_WIRE_FLAGS,
              });

              initial.send(
                {
                  kind: "thread.updated",
                  sequence: 10_050,
                  location: "active",
                  thread: { ...v2ThreadShell, title: "Should not commit before missing patch" },
                },
                {
                  kind: "thread.patched",
                  sequence: 10_100,
                  location: "active",
                  threadId: ThreadId.make("thread-missing-in-replay"),
                  patch: { title: "Missing during replay" },
                },
                { kind: "synchronized", throughSequence: 10_900 },
              );
              yield* Deferred.await(reloadStarted);
              expect(reloadQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);

              // Trailing items on the invalidated attempt must also be dropped while reload is pending.
              initial.send({ kind: "synchronized", throughSequence: 11_500 });
              yield* TestClock.adjust("1 millis");

              const beforeReload = yield* SubscriptionRef.get(shellState);
              expect(beforeReload.status).toBe("synchronizing");
              expect(Option.getOrThrow(beforeReload.snapshot).snapshotSequence).toBe(10_000);
              expect(Option.getOrThrow(beforeReload.snapshot).threads[0]?.title).toBe(
                v2ThreadShell.title,
              );

              yield* Deferred.succeed(reloadGate, undefined);
              const reloaded = yield* Queue.take(subs.queue);
              expect(reloaded.input).toMatchObject({
                afterSequence: 12_000,
                knownProjectIdentities: "identities-reload",
                ...FAMILY_FLAGS,
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              expect(reloaded.input).not.toHaveProperty("httpSnapshotFallback");
              reloaded.send({ kind: "synchronized" });
              yield* awaitLiveAt(shellState, 12_000);
            }),
        ),
      );
    },
  );
});
