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
import * as Clock from "effect/Clock";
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
  applyShellStreamEventsWithStatus,
  makeEnvironmentShellState,
} from "../src/state/shell.ts";
import {
  v2Project,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import {
  FakeWebSocket,
  type FakeHost,
  type FakeHostOptions,
  type FakeRpcRequestFrame,
} from "../testkit/FakeHost.ts";
import type { InMemoryStorage } from "../testkit/FakePlatform.ts";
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
const FAMILY_ORIGIN: Persistence.ShellCacheOrigin = { ...RECENT_ORIGIN, ...FAMILY_FLAGS };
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

const defineBox = (id: string, extra?: Partial<FakeHostOptions>) =>
  Story.Host.define(id, {
    label: id,
    httpBaseUrl: `https://${id}.example.test`,
    serverVersion: "1.0.0",
    ...extra,
  });

const defineFamilyBox = (
  id: string,
  serverConfig: FakeHostOptions["serverConfig"] = {
    shellThreadFamilies: true,
    shellOlderSettled: true,
  },
) => defineBox(id, { capabilities: FAMILY_CAPABILITIES, serverConfig });

const seedCache = (
  storage: InMemoryStorage,
  hostRef: Story.HostRef,
  snapshotSequence: number,
  origin?: Persistence.ShellCacheOrigin,
) => {
  storage.shellCache.set(hostRef.environmentId, {
    ...v2ShellSnapshot,
    snapshotSequence,
    ...(origin === undefined ? {} : { origin }),
  });
};

const snapshotItem = (
  snapshotSequence: number,
  overrides?: Partial<OrchestrationV2ShellSnapshot>,
): OrchestrationV2ShellStreamItemType => ({
  kind: "snapshot",
  snapshot: { ...v2ShellSnapshot, snapshotSequence, ...overrides },
});

const enrichmentItem = (
  snapshot: OrchestrationV2ShellSnapshot,
  snapshotSequence = snapshot.snapshotSequence,
): OrchestrationV2ShellStreamItemType => ({
  kind: "snapshot",
  snapshot: {
    ...snapshot,
    snapshotSequence,
    projects: snapshot.projects.map((project) => ({ ...project })),
    threads: [],
    archivedThreads: [],
  },
  resolvedRepositoryIdentityRoots: snapshot.projects.map((project) => project.workspaceRoot),
});

const threadUpdated = (
  sequence: number,
  thread?: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellStreamItemType => ({
  kind: "thread.updated",
  sequence,
  location: "active",
  thread: { ...v2ThreadShell, ...thread },
});

const threadRemoved = (
  sequence: number,
  threadId: string | ThreadId,
): OrchestrationV2ShellStreamItemType => ({
  kind: "thread.removed",
  sequence,
  location: "active",
  threadId: typeof threadId === "string" ? ThreadId.make(threadId) : threadId,
});

const threadPatched = (
  sequence: number,
  threadId: string | ThreadId,
  patch: { readonly title?: string },
): OrchestrationV2ShellStreamItemType => ({
  kind: "thread.patched",
  sequence,
  location: "active",
  threadId: typeof threadId === "string" ? ThreadId.make(threadId) : threadId,
  patch,
});

const synchronizedItem = (throughSequence?: number): OrchestrationV2ShellStreamItemType =>
  throughSequence === undefined
    ? { kind: "synchronized" }
    : { kind: "synchronized", throughSequence };

const httpShellJson = (snapshot: OrchestrationV2ShellSnapshot, projectIdentities?: string) =>
  Response.json(
    encodeHttpShellSnapshot({
      ...snapshot,
      ...(projectIdentities === undefined ? {} : { projectIdentities }),
    }),
  );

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

type HttpShellResponder = (
  query: RecordedHttpShellQuery,
  count: number,
) => Response | Effect.Effect<Response>;

const parseHttpShellQuery = (url: URL): RecordedHttpShellQuery => ({
  omitIdleSubagents: url.searchParams.get("omitIdleSubagents") === "1",
  omitOlderSettled: url.searchParams.get("omitOlderSettled") === "1",
  resumeFrom: url.searchParams.has("resumeFrom")
    ? Number(url.searchParams.get("resumeFrom"))
    : undefined,
});

const installShellHost = Effect.fn("ShellStory.installShellHost")(function* (
  host: FakeHost,
  options?: {
    readonly http?: "snapshot" | "incrementing" | "resumable" | HttpShellResponder;
    readonly onSub?: (sub: RecordedShellSub, index: number) => Effect.Effect<void>;
  },
) {
  const subs = yield* Queue.unbounded<RecordedShellSub>();
  const allSubs: Array<RecordedShellSub> = [];
  const httpQueries: Array<RecordedHttpShellQuery> = [];

  const responder: HttpShellResponder | undefined =
    options?.http === "snapshot"
      ? (_query, count) =>
          httpShellJson(
            { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
            `identities-${count}`,
          )
      : options?.http === "incrementing"
        ? (_query, count) =>
            httpShellJson(
              { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + count - 1 },
              `identities-${count}`,
            )
        : options?.http === "resumable"
          ? () => Response.json({ resumable: true })
          : options?.http;

  if (responder !== undefined) {
    host.setHttpHandler("/api/orchestration/shell", ({ url }) =>
      Effect.suspend(() => {
        const query = parseHttpShellQuery(url);
        httpQueries.push(query);
        const result = responder(query, httpQueries.length);
        return Effect.isEffect(result) ? result : Effect.succeed(result);
      }),
    );
  }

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
          die: (message) => socket.sendExitDie(request.id, new Error(message)),
          endClean: () => socket.sendExitSuccess(request.id, null),
        };
        const index = allSubs.length;
        allSubs.push(sub);
        yield* Queue.offer(subs, sub);
        if (options?.onSub !== undefined) {
          yield* options.onSub(sub, index);
        }
        yield* Deferred.await(interrupted);
      }),
  );

  return {
    subs,
    allSubs,
    takeSub: Queue.take(subs),
    httpQueries,
  };
});

const startShellState = (state: Story.ClientStoryState, hostRef: Story.HostRef) =>
  state
    .registry()
    .run(hostRef.environmentId, makeEnvironmentShellState())
    .pipe(Effect.provide(state.runtimeContext()));

const awaitLiveAt = (
  shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  sequence: number,
) =>
  Story.awaitRef(
    shellState,
    (s) =>
      s.status === "live" &&
      Option.exists(s.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
  );

const currentSnapshot = (shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState>) =>
  SubscriptionRef.get(shellState).pipe(Effect.map((s) => Option.getOrThrow(s.snapshot)));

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

const watchShellUntil = (
  shellState: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  until: (entry: {
    readonly status: EnvironmentShellState["status"];
    readonly sequence: number | undefined;
  }) => boolean,
) =>
  SubscriptionRef.changes(shellState).pipe(
    Stream.map((s) => ({
      status: s.status,
      sequence: Option.getOrUndefined(s.snapshot)?.snapshotSequence,
    })),
    Stream.takeUntil(until),
    Stream.runCollect,
    Effect.forkScoped({ startImmediately: true }),
  );

const registerRelayWithShell = Effect.fn("ShellStory.registerRelayWithShell")(function* (
  state: Story.ClientStoryState,
  hostRef: Story.HostRef,
) {
  yield* Story.Client.registerRelay(hostRef).run(state);
  yield* state.registry().setEnabled(hostRef.environmentId, false);
  const shellState = yield* startShellState(state, hostRef);
  yield* state.registry().setEnabled(hostRef.environmentId, true);
  yield* state.awaitState(hostRef.environmentId, (s) => s.phase === "connected");
  return shellState;
});

describe("Spec: Environment Shell Synchronization", () => {
  it.effect(
    "batches deltas, ignores stale/unknown events, resets on authoritative snapshots, reuses unchanged rows, and debounces dirty-only persistence",
    () => {
      const batchBox = defineBox("env-shell-batch");
      const persistBox = defineBox("env-shell-persist");
      const story = Story.make({
        name: "shell-batching-resets-reuse-and-persistence",
        hosts: [batchBox, persistBox],
      });

      const fiftyRows: ReadonlyArray<OrchestrationV2ThreadShell> = Array.from(
        { length: 50 },
        (_, index) => ({ ...v2ThreadShell, id: ThreadId.make(`thread-${index}`) }),
      );

      return story(
        Story.Client.registerBearer(batchBox, { bearerToken: "batch-token" }),
        Story.Client.registerBearer(persistBox, { bearerToken: "persist-token" }),
        Story.Client.awaitConnected(batchBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(persistBox, { minGeneration: 1 }),
        Story.do(
          "verifies delta batching, reducer indexing, resets, and row identity reuse",
          (state) =>
            Effect.gen(function* () {
              const shellHost = yield* installShellHost(state.host(batchBox));
              const shellState = yield* startShellState(state, batchBox);
              const sub = yield* shellHost.takeSub;

              sub.send(snapshotItem(1, { threads: fiftyRows }), synchronizedItem());
              yield* awaitLiveAt(shellState, 1);

              const batch50 = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.drop(1),
                Stream.takeUntil((s) =>
                  Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 51),
                ),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );
              sub.send(
                ...Array.from({ length: 50 }, (_, index) =>
                  threadUpdated(2 + index, {
                    id: ThreadId.make(`thread-${index}`),
                    title: "Updated",
                  }),
                ),
              );
              const batch50States = Array.from(yield* Fiber.join(batch50));
              expect(
                batch50States.map((s) => Option.getOrThrow(s.snapshot).snapshotSequence),
              ).toEqual([17, 33, 49, 51]);
              const atFiftyOne = Option.getOrThrow(batch50States.at(-1)!.snapshot);
              expect(atFiftyOne.threads.map((thread) => thread.id)).toEqual(
                Array.from({ length: 50 }, (_, index) => `thread-${index}`),
              );

              let rowVisits = 0;
              const makeCountingRow = (
                index: number,
                title?: string,
              ): OrchestrationV2ThreadShell => ({
                ...v2ThreadShell,
                ...(title === undefined ? {} : { title }),
                get id() {
                  rowVisits += 1;
                  return ThreadId.make(`thread-${index}`);
                },
              });
              const indexed = applyShellStreamEventsWithStatus(
                {
                  ...LIVE_SHELL_SNAPSHOT,
                  threads: Array.from({ length: 50 }, (_, index) => makeCountingRow(index)),
                },
                Array.from({ length: 50 }, (_, index) => ({
                  kind: "thread.updated" as const,
                  sequence: 2 + index,
                  location: "active" as const,
                  thread: makeCountingRow(index, "Indexed"),
                })),
              );
              expect(indexed.snapshot.snapshotSequence).toBe(51);
              expect(rowVisits).toBeLessThanOrEqual(50 * 6);

              const withUnknown = applyShellStreamEventsWithStatus(atFiftyOne, [
                { kind: "future.event", sequence: 99 } as never,
                {
                  kind: "thread.removed",
                  sequence: 52,
                  location: "active",
                  threadId: ThreadId.make("thread-0"),
                },
              ]);
              expect(withUnknown.missingPatchTarget).toBe(false);
              expect(withUnknown.snapshot.snapshotSequence).toBe(52);

              const beforeRemovalGen = batch50States.at(-1)!.generation;
              sub.send(threadRemoved(52, "thread-0"), threadRemoved(51, "thread-1"));
              const removedState = yield* awaitLiveAt(shellState, 52);
              expect(removedState.generation).toBe(beforeRemovalGen);
              expect([...removedState.removedAt]).toEqual([[ThreadId.make("thread-0"), 52]]);

              const resetRow: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("reset-row"),
              };
              sub.send(
                threadRemoved(52, "thread-0"),
                snapshotItem(2, { threads: [resetRow] }),
                threadRemoved(2, resetRow.id),
                threadUpdated(3, { ...resetRow, title: "After reset" }),
                synchronizedItem(),
                threadUpdated(4, { ...resetRow, title: "After completion" }),
              );
              const resetState = yield* awaitLiveAt(shellState, 4);
              expect(resetState.generation).toBeGreaterThan(removedState.generation);
              expect(resetState.removedAt.size).toBe(0);
              expect(Option.getOrThrow(resetState.snapshot).threads).toMatchObject([
                { ...resetRow, title: "After completion" },
              ]);

              const renamed: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("renamed-thread"),
              };
              const linked: OrchestrationV2ThreadShell = {
                ...v2ThreadShell,
                id: ThreadId.make("linked-thread"),
                pullRequests: [TEST_PR_LINK],
              };
              sub.send(snapshotItem(2, { threads: [v2ThreadShell, renamed, linked] }));
              const previous = Option.getOrThrow((yield* awaitLiveAt(shellState, 2)).snapshot);

              const { pullRequests: _omitted, ...unlinked } = linked;
              sub.send(
                snapshotItem(3, {
                  threads: [
                    { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
                    { ...renamed, title: "Renamed on reconnect" },
                    unlinked,
                  ],
                }),
              );
              const replacement = Option.getOrThrow((yield* awaitLiveAt(shellState, 3)).snapshot);
              expect(replacement.threads[0]).toBe(previous.threads[0]);
              expect(replacement.threads[1]).not.toBe(previous.threads[1]);
              expect(replacement.threads[1]?.title).toBe("Renamed on reconnect");
              expect(replacement.threads[2]?.pullRequests).toBeUndefined();
            }),
        ),
        Story.do("verifies dirty-only debounced persistence and finalizer flush", (state) =>
          Effect.gen(function* () {
            const shellHost = yield* installShellHost(state.host(persistBox));
            const saved: Array<readonly [number, string | undefined]> = [];
            state.storage.beforeSaveShell = (envId, snapshot) =>
              Effect.sync(() => {
                if (envId === persistBox.environmentId) {
                  saved.push([snapshot.snapshotSequence, snapshot.projects[0]?.title]);
                }
              });

            yield* Effect.scoped(
              Effect.gen(function* () {
                const shellState = yield* startShellState(state, persistBox);
                const sub = yield* shellHost.takeSub;

                sub.send(snapshotItem(1), synchronizedItem());
                yield* awaitLiveAt(shellState, 1);
                yield* TestClock.adjust("500 millis");
                expect(saved).toEqual([[1, v2Project.title]]);

                sub.send(threadUpdated(10));
                const atTen = Option.getOrThrow((yield* awaitLiveAt(shellState, 10)).snapshot);
                yield* TestClock.adjust("10 seconds");
                expect(saved).toHaveLength(1);

                sub.send({
                  kind: "snapshot",
                  snapshot: {
                    ...atTen,
                    projects: atTen.projects.map((project) => ({ ...project })),
                  },
                  resolvedRepositoryIdentityRoots: atTen.projects.map(
                    (project) => project.workspaceRoot,
                  ),
                });
                yield* Effect.yieldNow;
                yield* TestClock.adjust("10 seconds");
                expect(saved).toHaveLength(1);
                expect((yield* currentSnapshot(shellState)).snapshotSequence).toBe(10);

                sub.send(snapshotItem(4));
                yield* awaitLiveAt(shellState, 4);
                yield* TestClock.adjust("10 seconds");
                expect(saved).toHaveLength(2);

                sub.send(
                  snapshotItem(4, {
                    projects: [{ ...v2Project, title: "Changed at same sequence" }],
                  }),
                );
                yield* Story.awaitRef(shellState, (s) =>
                  Option.exists(
                    s.snapshot,
                    (snap) => snap.projects[0]?.title === "Changed at same sequence",
                  ),
                );
              }),
            );

            expect(saved).toEqual([
              [1, v2Project.title],
              [4, v2Project.title],
              [4, "Changed at same sequence"],
            ]);
            expect(state.storage.shellCache.get(persistBox.environmentId)?.projects[0]?.title).toBe(
              "Changed at same sequence",
            );
          }),
        ),
      );
    },
  );

  it.effect(
    "publishes meaningful status transitions and handles omissions, enrichment, reconnect resume, migration reload, and in-place credential rotation",
    () => {
      const statusBox = defineBox("env-shell-status");
      const familyBox = defineBox("env-shell-family", {
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });
      const rotateBox = defineBox("env-cred-rotate", {
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });
      const story = Story.make({
        name: "shell-status-omissions-migration-and-rotation",
        hosts: [statusBox, familyBox, rotateBox],
      });

      return story(
        Story.Client.registerBearer(statusBox, { bearerToken: "status-token" }),
        Story.Client.awaitConnected(statusBox, { minGeneration: 1 }),
        Story.do(
          "publishes only live -> cached -> synchronizing -> cached across reconnects",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(statusBox);
              const shellHost = yield* installShellHost(host);
              const shellState = yield* startShellState(state, statusBox);
              (yield* shellHost.takeSub).send(snapshotItem(1), synchronizedItem());
              yield* awaitLiveAt(shellState, 1);

              let cachedCount = 0;
              const statusesFiber = yield* SubscriptionRef.changes(shellState).pipe(
                Stream.map((s) => s.status),
                Stream.takeUntil((status) => status === "cached" && ++cachedCount === 2),
                Stream.runCollect,
                Effect.forkScoped({ startImmediately: true }),
              );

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
        Story.Host.configure(familyBox, "set databaseMigration=70", (host) => {
          host.serverConfig = {
            ...host.serverConfig,
            environment: { ...host.descriptor, databaseMigration: 70 },
          };
        }),
        Story.Client.registerBearer(familyBox, { bearerToken: "family-token" }),
        Story.Client.awaitConnected(familyBox, { minGeneration: 1 }),
        Story.do(
          "opts into omissions, distinguishes enrichment from authoritative resets, resumes on reconnect, and reloads on migration",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(familyBox);
              const shellHost = yield* installShellHost(host, {
                http: () => httpShellJson(LIVE_SHELL_SNAPSHOT),
              });
              const shellState = yield* startShellState(state, familyBox);

              const first = yield* shellHost.takeSub;
              expect(first.input).toMatchObject({ afterSequence: 1, ...FAMILY_FLAGS });
              expect(shellHost.httpQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);
              const loaded = yield* Story.awaitRef(shellState, (s) => s.generation > 0);
              expect(loaded.removedAt.size).toBe(0);

              const gone = ThreadId.make("thread-gone");
              first.send(
                {
                  kind: "snapshot",
                  snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [] },
                  resolvedRepositoryIdentityRoots: [],
                },
                threadRemoved(2, gone),
              );
              const removed = yield* Story.awaitRef(shellState, (s) => s.removedAt.size > 0);
              expect(removed.generation).toBe(loaded.generation);
              expect(removed.removedAt.get(gone)).toBe(2);

              first.send(snapshotItem(5));
              const reset = yield* Story.awaitRef(
                shellState,
                (s) => s.generation > loaded.generation,
              );
              expect(reset.removedAt.size).toBe(0);

              yield* reconnectAfterDrop(state, familyBox, 2);
              const resumed = yield* shellHost.takeSub;
              expect(resumed.input).toMatchObject({ afterSequence: 5, ...FAMILY_FLAGS });
              expect(shellHost.httpQueries).toHaveLength(1);

              host.serverConfig = {
                ...host.serverConfig,
                environment: { ...host.descriptor, databaseMigration: 71 },
              };
              yield* reconnectAfterDrop(state, familyBox, 3);
              yield* shellHost.takeSub;
              expect(shellHost.httpQueries).toHaveLength(2);
            }),
        ),
        Story.do("keeps live stream uninterrupted across in-place credential rotation", (state) =>
          Effect.gen(function* () {
            const host = state.host(rotateBox);
            const shellHost = yield* installShellHost(host, { http: "snapshot" });
            const connectionId = `bearer:${rotateBox.environmentId}`;
            const makeRegistration = (token: string) =>
              new BearerConnectionRegistration({
                target: new BearerConnectionTarget({
                  environmentId: rotateBox.environmentId,
                  label: "Rotate Box",
                  connectionId,
                }),
                profile: new BearerConnectionProfile({
                  connectionId,
                  environmentId: rotateBox.environmentId,
                  label: "Rotate Box",
                  httpBaseUrl: host.httpBaseUrl,
                  wsBaseUrl: host.wsBaseUrl,
                }),
                credential: new BearerConnectionCredential({ token }),
              });

            yield* state.platform.setPlatformRegistrations([makeRegistration("token-v1")]);
            yield* state.awaitState(rotateBox.environmentId, (s) => s.phase === "connected");
            const shellState = yield* startShellState(state, rotateBox);

            const sub = yield* shellHost.takeSub;
            sub.send(synchronizedItem());
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
            expect(shellHost.httpQueries).toHaveLength(1);

            yield* state.platform.setPlatformRegistrations([makeRegistration("token-v2")]);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            expect(
              (yield* state.currentPrepared(rotateBox.environmentId))?.httpAuthorization,
            ).toEqual({
              _tag: "Bearer",
              token: "token-v2",
            });

            sub.send(threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread"));
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);
            expect(shellHost.httpQueries).toHaveLength(1);
            expect(shellHost.allSubs).toHaveLength(1);
          }),
        ),
      );
    },
  );

  it.effect(
    "validates cold-start cache origins, preloads early HTTP on relay routes, enforces 12h mid-handshake expiry, guards deferred PR fills, and bounds stalled HTTP to 30ms",
    () => {
      const coldBox = defineBox("env-cold-origin");
      const noCacheRelay = defineFamilyBox("env-early-nocache");
      const expiringRelay = defineFamilyBox("env-early-expiring");
      const mismatchRelay = defineFamilyBox("env-early-mismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const prRaceRelay = defineFamilyBox("env-pr-race");
      const pendingHttpRelay = defineFamilyBox("env-pending-http");
      const stalledEmptyRelay = defineFamilyBox("env-stalled-empty");

      const story = Story.make({
        name: "cold-start-early-http-pr-race-and-stalled-grace",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [
          coldBox,
          noCacheRelay,
          expiringRelay,
          mismatchRelay,
          prRaceRelay,
          pendingHttpRelay,
          stalledEmptyRelay,
        ],
        seedStorage: (storage) => {
          seedCache(storage, noCacheRelay, CACHED_SEQUENCE);
          seedCache(storage, expiringRelay, CACHED_SEQUENCE, {
            ...FAMILY_ORIGIN,
            snapshotAt: NOW - 12 * HOUR + 1,
          });
          seedCache(storage, pendingHttpRelay, CACHED_SEQUENCE, FAMILY_ORIGIN);
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Client.registerBearer(coldBox, { bearerToken: "cold-token" }),
        Story.Client.awaitConnected(coldBox, { minGeneration: 1 }),
        Story.Relay.linkHost(noCacheRelay),
        Story.Relay.linkHost(expiringRelay),
        Story.Relay.linkHost(mismatchRelay),
        Story.Relay.linkHost(prRaceRelay),
        Story.Relay.linkHost(pendingHttpRelay),
        Story.Relay.linkHost(stalledEmptyRelay),

        Story.do("preloads HTTP on prepared relay with no resumable origin", (state) =>
          Effect.gen(function* () {
            const host = state.host(noCacheRelay);
            const configGate = yield* Deferred.make<void>();
            host.setDeferInitialConfig(configGate);
            const shellHost = yield* installShellHost(host, { http: "snapshot" });
            yield* Story.Client.registerRelay(noCacheRelay).run(state);
            const shellState = yield* startShellState(state, noCacheRelay);

            const early = yield* Story.awaitRef(shellState, (s) =>
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === HTTP_SEQUENCE),
            );
            expect(early.status).not.toBe("live");
            expect(early.generation).toBeGreaterThan(0);
            expect(shellHost.httpQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);

            const sub = yield* shellHost.takeSub;
            expect(sub.input).toMatchObject({
              afterSequence: HTTP_SEQUENCE,
              knownProjectIdentities: "identities-1",
              ...FAMILY_FLAGS,
            });
            expect(sub.input).not.toHaveProperty("httpSnapshotFallback");

            yield* Deferred.succeed(configGate, undefined);
            yield* state.awaitState(noCacheRelay.environmentId, (s) => s.phase === "connected");
            sub.send(synchronizedItem());
            yield* awaitLiveAt(shellState, HTTP_SEQUENCE);
            expect(shellHost.httpQueries).toHaveLength(1);
          }),
        ),

        Story.do(
          "reloads on mid-handshake 12h expiry and descriptor/config omission mismatch",
          (state) =>
            Effect.gen(function* () {
              const expiringHost = state.host(expiringRelay);
              const ticketStarted = yield* Deferred.make<void>();
              const ticketGate = yield* Deferred.make<void>();
              expiringHost.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(ticketStarted, undefined);
                  yield* Deferred.await(ticketGate);
                  return Response.json({
                    ticket: "ws-ticket-expiring",
                    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000)),
                  });
                }),
              );
              const expiringShell = yield* installShellHost(expiringHost, {
                http: (query, count) =>
                  query.resumeFrom !== undefined
                    ? Response.json({ resumable: true })
                    : httpShellJson(
                        { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE },
                        `identities-${count}`,
                      ),
              });
              yield* Story.Client.registerRelay(expiringRelay).run(state);
              const expiringState = yield* startShellState(state, expiringRelay);
              yield* Deferred.await(ticketStarted);
              yield* TestClock.adjust("1 millis");
              yield* Deferred.succeed(ticketGate, undefined);
              yield* state.awaitState(expiringRelay.environmentId, (s) => s.phase === "connected");

              const expiringSub = yield* expiringShell.takeSub;
              expect(expiringShell.httpQueries).toEqual([
                { ...FAMILY_FLAGS, resumeFrom: undefined },
              ]);
              expect(expiringSub.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
              });
              expect(expiringSub.input).not.toHaveProperty("httpSnapshotFallback");
              expiringSub.send(synchronizedItem());
              yield* awaitLiveAt(expiringState, HTTP_SEQUENCE);

              const mismatchHost = state.host(mismatchRelay);
              const configGate = yield* Deferred.make<void>();
              mismatchHost.setDeferInitialConfig(configGate);
              const mismatchShell = yield* installShellHost(mismatchHost, { http: "incrementing" });
              yield* Story.Client.registerRelay(mismatchRelay).run(state);
              const mismatchState = yield* startShellState(state, mismatchRelay);

              const openingSub = yield* mismatchShell.takeSub;
              expect(openingSub.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
                ...FAMILY_FLAGS,
              });

              yield* Deferred.succeed(configGate, undefined);
              yield* state.awaitState(mismatchRelay.environmentId, (s) => s.phase === "connected");

              const reloadedSub = yield* mismatchShell.takeSub;
              expect(reloadedSub.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE + 1,
                knownProjectIdentities: "identities-2",
              });
              expect(reloadedSub.input).not.toHaveProperty("omitIdleSubagents");
              expect(reloadedSub.input).not.toHaveProperty("omitOlderSettled");
              expect(mismatchShell.httpQueries).toEqual([
                { ...FAMILY_FLAGS, resumeFrom: undefined },
                { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
              ]);

              reloadedSub.send(synchronizedItem());
              yield* awaitLiveAt(mismatchState, HTTP_SEQUENCE + 1);
              yield* TestClock.adjust("500 millis");
              expect(state.storage.shellCache.get(mismatchRelay.environmentId)).toMatchObject({
                snapshotSequence: HTTP_SEQUENCE + 1,
                origin: { ...CURRENT_ORIGIN, snapshotAt: NOW + 1 },
              });
            }),
        ),

        Story.do("validates all cold-start cache origin cases without rebooting", (state) =>
          Effect.gen(function* () {
            const shellHost = yield* installShellHost(state.host(coldBox), { http: "snapshot" });
            const cases: ReadonlyArray<{
              readonly makeOrigin: (now: number) => Persistence.ShellCacheOrigin | undefined;
              readonly resumes: boolean;
            }> = [
              {
                makeOrigin: (now) => ({ ...CURRENT_ORIGIN, snapshotAt: now - HOUR }),
                resumes: true,
              },
              { makeOrigin: () => undefined, resumes: false },
              {
                makeOrigin: (now) => ({
                  ...CURRENT_ORIGIN,
                  databaseMigration: 70,
                  snapshotAt: now - HOUR,
                }),
                resumes: false,
              },
              {
                makeOrigin: (now) => ({
                  ...CURRENT_ORIGIN,
                  serverVersion: "0.9.0",
                  snapshotAt: now - HOUR,
                }),
                resumes: false,
              },
              {
                makeOrigin: (now) => ({ ...CURRENT_ORIGIN, snapshotAt: now - 12 * HOUR }),
                resumes: false,
              },
            ];

            for (const { makeOrigin, resumes } of cases) {
              const now = yield* Clock.currentTimeMillis;
              const loadsBefore = shellHost.httpQueries.length;
              seedCache(state.storage, coldBox, CACHED_SEQUENCE, makeOrigin(now));
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const shellState = yield* startShellState(state, coldBox);
                  const sub = yield* shellHost.takeSub;
                  const sequence = resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE;
                  expect(sub.input).toMatchObject({ afterSequence: sequence });
                  if (resumes) {
                    expect(sub.input).toMatchObject({ httpSnapshotFallback: true });
                  } else {
                    expect(sub.input).not.toHaveProperty("httpSnapshotFallback");
                  }
                  expect(shellHost.httpQueries.length - loadsBefore).toBe(resumes ? 0 : 1);

                  sub.send(synchronizedItem());
                  expect((yield* awaitLiveAt(shellState, sequence)).generation).toBeGreaterThan(0);

                  if (!resumes) {
                    yield* TestClock.adjust("500 millis");
                    expect(state.storage.shellCache.get(coldBox.environmentId)).toMatchObject({
                      snapshotSequence: HTTP_SEQUENCE,
                      origin: { ...CURRENT_ORIGIN, snapshotAt: now },
                    });
                  }
                }),
              );
            }
          }),
        ),

        Story.do(
          "guards socket-confirmed rows from late deferred PR link fills and handles pending or 30ms stalled HTTP",
          (state) =>
            Effect.gen(function* () {
              const prShell = yield* installShellHost(state.host(prRaceRelay), {
                http: () =>
                  httpShellJson({
                    ...v2ShellSnapshot,
                    snapshotSequence: HTTP_SEQUENCE,
                    threads: [{ ...v2ThreadShell, pullRequests: [STALE_PR_LINK] }],
                  }),
              });
              const prState = yield* registerRelayWithShell(state, prRaceRelay);
              const prSub = yield* prShell.takeSub;
              expect(prShell.httpQueries).toHaveLength(1);
              expect(prSub.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
              prSub.send(
                snapshotItem(HTTP_SEQUENCE + 1, {
                  threads: [{ ...v2ThreadShell, pullRequests: [] }],
                }),
                synchronizedItem(),
              );
              yield* awaitLiveAt(prState, HTTP_SEQUENCE + 1);

              yield* TestClock.adjust("1 millis");
              yield* TestClock.adjust("500 millis");
              expect(
                state.storage.shellCache.get(prRaceRelay.environmentId)?.threads[0]?.pullRequests,
              ).toEqual([]);
              expect((yield* currentSnapshot(prState)).threads[0]?.pullRequests).toEqual([]);

              const pendingGate = yield* Deferred.make<void>();
              let pendingCompleted = 0;
              const pendingShell = yield* installShellHost(state.host(pendingHttpRelay), {
                http: Effect.fn("pendingHttp")(function* () {
                  yield* Deferred.await(pendingGate);
                  pendingCompleted += 1;
                  return httpShellJson({ ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE });
                }),
              });
              const pendingState = yield* registerRelayWithShell(state, pendingHttpRelay);
              const pendingSub = yield* pendingShell.takeSub;
              expect(pendingSub.input).toMatchObject({
                afterSequence: CACHED_SEQUENCE,
                httpSnapshotFallback: true,
              });
              pendingSub.send(
                threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread"),
                synchronizedItem(),
              );
              yield* awaitLiveAt(pendingState, HTTP_SEQUENCE + 1);

              yield* Deferred.succeed(pendingGate, undefined);
              yield* TestClock.adjust("1 millis");
              expect(pendingCompleted).toBe(0);
              expect((yield* currentSnapshot(pendingState)).snapshotSequence).toBe(
                HTTP_SEQUENCE + 1,
              );

              const stalledHost = state.host(stalledEmptyRelay);
              const stalledStarted = yield* Deferred.make<void>();
              const stalledGate = yield* Deferred.make<void>();
              let stalledCompleted = 0;
              const stalledShell = yield* installShellHost(stalledHost, {
                http: Effect.fn("stalledHttp")(function* () {
                  yield* Deferred.succeed(stalledStarted, undefined);
                  yield* Deferred.await(stalledGate);
                  stalledCompleted += 1;
                  return httpShellJson({ ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE });
                }),
              });
              const stalledState = yield* registerRelayWithShell(state, stalledEmptyRelay);
              yield* Deferred.await(stalledStarted);
              yield* TestClock.adjust("30 millis");

              const stalledSub = yield* stalledShell.takeSub;
              expect(stalledSub.input).toEqual({
                ...FAMILY_FLAGS,
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              stalledSub.send(snapshotItem(HTTP_SEQUENCE + 1), synchronizedItem());
              yield* awaitLiveAt(stalledState, HTTP_SEQUENCE + 1);

              yield* Deferred.succeed(stalledGate, undefined);
              yield* TestClock.adjust("1 millis");
              expect(stalledCompleted).toBe(0);
              expect(stalledHost.endpointBehavior().abortedHttpCount).toBeGreaterThanOrEqual(1);
            }),
        ),
      );
    },
  );

  it.effect(
    "recovers from stream defects, 30s completion watchdog timeouts, premature EOF, empty synchronized, and snapshot-required fallbacks",
    () => {
      const defectBox = defineBox("env-shell-defect");
      const watchdogBox = defineBox("env-shell-watchdog");
      const eofBox = defineBox("env-shell-eof");
      const fallbackBox = defineBox("env-shell-fallback");

      const story = Story.make({
        name: "shell-defect-watchdog-eof-and-snapshot-required",
        hosts: [defectBox, watchdogBox, eofBox, fallbackBox],
        seedStorage: (storage) => {
          seedCache(storage, defectBox, CACHED_SEQUENCE, RECENT_ORIGIN);
          seedCache(storage, watchdogBox, 10_000, RECENT_ORIGIN);
          seedCache(storage, fallbackBox, CACHED_SEQUENCE, RECENT_ORIGIN);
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

        Story.do("recovers from stream defects on reconnect and after 250ms backoff", (state) =>
          Effect.gen(function* () {
            const shellHost = yield* installShellHost(state.host(defectBox));
            const shellState = yield* startShellState(state, defectBox);

            const first = yield* shellHost.takeSub;
            first.send(
              threadUpdated(CACHED_SEQUENCE + 1, { status: "completed" }),
              synchronizedItem(),
            );
            yield* awaitLiveAt(shellState, CACHED_SEQUENCE + 1);

            first.die("shell invariant failed");
            yield* Story.awaitRef(shellState, (s) =>
              Option.exists(s.error, (err) => err === "Could not synchronize environment data."),
            );

            yield* reconnectAfterDrop(state, defectBox, 2);
            const resumed = yield* shellHost.takeSub;
            expect(resumed.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 1 });
            resumed.send(
              threadUpdated(CACHED_SEQUENCE + 2, { status: "running" }),
              synchronizedItem(),
            );
            const running = yield* awaitLiveAt(shellState, CACHED_SEQUENCE + 2);
            expect(running.error).toEqual(Option.none());
            expect(Option.getOrThrow(running.snapshot).threads[0]?.status).toBe("running");

            resumed.die("second shell defect");
            yield* Story.awaitRef(shellState, (s) => Option.isSome(s.error));
            yield* TestClock.adjust("250 millis");
            const retried = yield* shellHost.takeSub;
            expect(retried.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 2 });
            retried.send(synchronizedItem());
            yield* awaitLiveAt(shellState, CACHED_SEQUENCE + 2);
          }),
        ),

        Story.do(
          "trips 30s completion watchdog, drops late markers, retries after 250ms, and preserves post-refusal watchdog",
          (state) =>
            Effect.gen(function* () {
              const shellHost = yield* installShellHost(state.host(watchdogBox));
              const shellState = yield* startShellState(state, watchdogBox);

              const hung = yield* shellHost.takeSub;
              expect(hung.input).toMatchObject({ afterSequence: 10_000 });
              expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");

              yield* TestClock.adjust("30 seconds");
              const timedOut = yield* SubscriptionRef.get(shellState);
              expect(timedOut.status).toBe("cached");
              expect(Option.isSome(timedOut.error)).toBe(true);

              hung.send(synchronizedItem(10_900));
              yield* TestClock.adjust("100 millis");
              expect((yield* SubscriptionRef.get(shellState)).status).toBe("cached");
              expect((yield* currentSnapshot(shellState)).snapshotSequence).toBe(10_000);

              yield* TestClock.adjust("150 millis");
              const retrySub = yield* shellHost.takeSub;
              retrySub.send(snapshotItem(10_400), synchronizedItem());
              expect((yield* awaitLiveAt(shellState, 10_400)).error).toEqual(Option.none());

              yield* reconnectAfterDrop(state, watchdogBox, 2);
              const refusedSub = yield* shellHost.takeSub;
              expect(refusedSub.input).toMatchObject({
                afterSequence: 10_400,
                httpSnapshotFallback: true,
              });
              refusedSub.send({ kind: "snapshot-required" });
              const hungReplacement = yield* shellHost.takeSub;
              expect(hungReplacement.input).not.toHaveProperty("afterSequence");

              yield* TestClock.adjust("30 seconds");
              const replacementTimedOut = yield* SubscriptionRef.get(shellState);
              expect(replacementTimedOut.status).toBe("cached");
              expect(Option.isSome(replacementTimedOut.error)).toBe(true);
            }),
        ),

        Story.do("recovers from premature clean EOF and synchronized without snapshot", (state) =>
          Effect.gen(function* () {
            const shellHost = yield* installShellHost(state.host(eofBox), {
              onSub: (sub, index) =>
                Effect.sync(() => {
                  if (index === 0) sub.endClean();
                  else if (index === 1) sub.send(synchronizedItem());
                  else sub.send(snapshotItem(21), synchronizedItem());
                }),
            });
            const shellState = yield* startShellState(state, eofBox);

            yield* shellHost.takeSub;
            yield* TestClock.adjust("250 millis");
            yield* shellHost.takeSub;
            yield* shellHost.takeSub;
            yield* awaitLiveAt(shellState, 21);
          }),
        ),

        Story.do(
          "reloads over HTTP on cold/warm snapshot-required and ignores trailing synchronized in same batch",
          (state) =>
            Effect.gen(function* () {
              let holdGate: Deferred.Deferred<void> | null = null;
              let httpStarted: Deferred.Deferred<void> | null = null;
              const shellHost = yield* installShellHost(state.host(fallbackBox), {
                http: Effect.fn("fallbackHttp")(function* (_query, count) {
                  if (httpStarted !== null) yield* Deferred.succeed(httpStarted, undefined);
                  if (holdGate !== null) yield* Deferred.await(holdGate);
                  return httpShellJson(
                    { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + count - 1 },
                    `identities-${count}`,
                  );
                }),
              });
              const shellState = yield* startShellState(state, fallbackBox);

              const coldResume = yield* shellHost.takeSub;
              expect(coldResume.input).toMatchObject({
                afterSequence: CACHED_SEQUENCE,
                httpSnapshotFallback: true,
              });
              expect(shellHost.httpQueries).toHaveLength(0);
              coldResume.send({ kind: "snapshot-required" });

              const coldReload = yield* shellHost.takeSub;
              expect(coldReload.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
              });
              expect(coldReload.input).not.toHaveProperty("httpSnapshotFallback");
              coldReload.send(synchronizedItem());
              expect((yield* awaitLiveAt(shellState, HTTP_SEQUENCE)).generation).toBeGreaterThan(0);

              holdGate = yield* Deferred.make<void>();
              httpStarted = yield* Deferred.make<void>();
              yield* reconnectAfterDrop(state, fallbackBox, 2);
              const warmResume = yield* shellHost.takeSub;
              expect(warmResume.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE,
                httpSnapshotFallback: true,
              });
              warmResume.send({ kind: "snapshot-required" }, synchronizedItem(10_900));
              yield* Deferred.await(httpStarted);
              const whileReloading = yield* SubscriptionRef.get(shellState);
              expect(whileReloading.status).toBe("synchronizing");
              expect(Option.getOrThrow(whileReloading.snapshot).snapshotSequence).toBe(
                HTTP_SEQUENCE,
              );

              yield* Deferred.succeed(holdGate, undefined);
              const warmReload = yield* shellHost.takeSub;
              expect(warmReload.input).toMatchObject({
                afterSequence: HTTP_SEQUENCE + 1,
                knownProjectIdentities: "identities-2",
              });
              expect(warmReload.input).not.toHaveProperty("httpSnapshotFallback");
              warmReload.send(synchronizedItem());
              yield* awaitLiveAt(shellState, HTTP_SEQUENCE + 1);
            }),
        ),
      );
    },
  );

  it.effect(
    "buffers opening-session shell items until initialConfig validates environmentId and flags, and preserves promoted relay subscriptions",
    () => {
      const wrongEnvBox = defineFamilyBox("env-open-wrong");
      const preMismatchRelay = defineFamilyBox("env-open-premismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const lateMismatchBox = defineFamilyBox("env-open-latemismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const cancelledBox = defineFamilyBox("env-open-cancelled");
      const promotedRelay = defineFamilyBox("env-open-promoted-relay");

      const story = Story.make({
        name: "opening-session-buffering-and-relay-promotion",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [wrongEnvBox, preMismatchRelay, lateMismatchBox, cancelledBox, promotedRelay],
      });

      return story(
        Story.Relay.linkHost(preMismatchRelay),
        Story.Relay.linkHost(promotedRelay),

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
            const shellHost = yield* installShellHost(host);
            yield* Story.Client.registerBearer(wrongEnvBox, { bearerToken: "open-1" }).run(state);
            const shellState = yield* startShellState(state, wrongEnvBox);

            const openingSub = yield* shellHost.takeSub;
            expect(openingSub.input).toEqual({
              ...FAMILY_FLAGS,
              ...SHELL_WIRE_FLAGS,
              requestCompletionMarker: true,
            });
            openingSub.send(snapshotItem(99), synchronizedItem());
            yield* TestClock.adjust("1 millis");
            expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());

            yield* Deferred.succeed(configGate, undefined);
            yield* state.awaitState(wrongEnvBox.environmentId, (s) => s.phase === "blocked");
            yield* TestClock.adjust("500 millis");
            expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());
            expect(state.storage.shellCache.has(wrongEnvBox.environmentId)).toBe(false);
          }),
        ),

        Story.do("handles pre- and post-registration omission mismatches cleanly", (state) =>
          Effect.gen(function* () {
            const preMismatchHost = state.host(preMismatchRelay);
            const preConfigGate = yield* Deferred.make<void>();
            const httpGate = yield* Deferred.make<void>();
            const httpStarted = yield* Deferred.make<void>();
            preMismatchHost.setDeferInitialConfig(preConfigGate);
            const preMismatchShell = yield* installShellHost(preMismatchHost, {
              http: Effect.fn("preMismatchHttp")(function* () {
                yield* Deferred.succeed(httpStarted, undefined);
                yield* Deferred.await(httpGate);
                return new Response("unavailable", { status: 503 });
              }),
            });
            yield* Story.Client.registerRelay(preMismatchRelay).run(state);
            const preMismatchState = yield* startShellState(state, preMismatchRelay);

            yield* Deferred.await(httpStarted);
            yield* Deferred.succeed(preConfigGate, undefined);
            yield* state.awaitState(preMismatchRelay.environmentId, (s) => s.phase === "connected");
            yield* Deferred.succeed(httpGate, undefined);

            const liveSub = yield* preMismatchShell.takeSub;
            expect(liveSub.input).toEqual({ ...SHELL_WIRE_FLAGS, requestCompletionMarker: true });
            liveSub.send(snapshotItem(42), synchronizedItem());
            yield* awaitLiveAt(preMismatchState, 42);

            const lateMismatchHost = state.host(lateMismatchBox);
            const lateConfigGate = yield* Deferred.make<void>();
            lateMismatchHost.setDeferInitialConfig(lateConfigGate);
            const lateMismatchShell = yield* installShellHost(lateMismatchHost);
            yield* Story.Client.registerBearer(lateMismatchBox, { bearerToken: "open-3" }).run(
              state,
            );
            const lateMismatchState = yield* startShellState(state, lateMismatchBox);

            const firstSub = yield* lateMismatchShell.takeSub;
            expect(firstSub.input).toEqual({
              ...FAMILY_FLAGS,
              ...SHELL_WIRE_FLAGS,
              requestCompletionMarker: true,
            });
            firstSub.send(snapshotItem(55), synchronizedItem());
            yield* TestClock.adjust("1 millis");
            expect((yield* SubscriptionRef.get(lateMismatchState)).snapshot).toEqual(Option.none());

            yield* Deferred.succeed(lateConfigGate, undefined);
            yield* state.awaitState(lateMismatchBox.environmentId, (s) => s.phase === "connected");
            const reloadedSub = yield* lateMismatchShell.takeSub;
            expect(reloadedSub.input).toEqual({
              ...SHELL_WIRE_FLAGS,
              requestCompletionMarker: true,
            });
            reloadedSub.send(snapshotItem(56), synchronizedItem());
            yield* awaitLiveAt(lateMismatchState, 56);
          }),
        ),

        Story.do(
          "recovers after cancelled opening session and never demotes live shell on promotion",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(cancelledBox);
              host.setDeferInitialConfig(yield* Deferred.make<void>());
              const shellHost = yield* installShellHost(host);
              yield* Story.Client.registerBearer(cancelledBox, { bearerToken: "open-4" }).run(
                state,
              );
              const shellState = yield* startShellState(state, cancelledBox);

              (yield* shellHost.takeSub).send(snapshotItem(77), synchronizedItem());
              yield* TestClock.adjust("1 millis");
              expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());

              const promotionGate = yield* Deferred.make<void>();
              host.setDeferInitialConfig(promotionGate);
              host.dropSockets({ code: 1012 });
              yield* state.awaitState(cancelledBox.environmentId, (s) => s.phase === "backoff");
              yield* TestClock.adjust("3 seconds");

              (yield* shellHost.takeSub).send(snapshotItem(78), synchronizedItem());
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

              yield* Deferred.succeed(promotionGate, undefined);
              yield* awaitLiveAt(shellState, 78);
              yield* state.awaitState(cancelledBox.environmentId, (s) => s.phase === "connected");
              yield* TestClock.adjust("1 millis");
              yield* Fiber.interrupt(watchFiber);
              expect(statusesAfterLive.length).toBeGreaterThanOrEqual(1);
              expect(statusesAfterLive.every((status) => status === "live")).toBe(true);
            }),
        ),

        Story.do(
          "preserves active subscribeShell across prepared descriptor refresh on promoted relay session",
          (state) =>
            Effect.gen(function* () {
              const shellHost = yield* installShellHost(state.host(promotedRelay));
              yield* Story.Client.registerRelay(promotedRelay).run(state);
              yield* state.awaitState(promotedRelay.environmentId, (s) => s.phase === "connected");
              const shellState = yield* startShellState(state, promotedRelay);

              const activeSub = yield* shellHost.takeSub;
              yield* state.registry().run(
                promotedRelay.environmentId,
                Effect.gen(function* () {
                  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  const current = Option.getOrThrow(
                    yield* SubscriptionRef.get(supervisor.prepared),
                  );
                  yield* SubscriptionRef.set(
                    supervisor.prepared,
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
              activeSub.send(snapshotItem(33), synchronizedItem());
              yield* awaitLiveAt(shellState, 33);
              expect(shellHost.allSubs).toHaveLength(1);
            }),
        ),
      );
    },
  );

  it.effect(
    "enforces synchronized throughSequence cursor discipline and invalidates missing active thread.patched batches",
    () => {
      const happyRelay = defineFamilyBox("env-through-happy");
      const partialBox = defineBox("env-through-partial");
      const wakeupBox = defineFamilyBox("env-through-wakeup");
      const disconnectBox = defineFamilyBox("env-through-disconnect");
      const livePatchBox = defineBox("env-missing-patch-live");
      const sameChunkRelay = defineFamilyBox("env-missing-patch-chunk");

      const story = Story.make({
        name: "through-sequence-and-missing-patch-invalidation",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [happyRelay, partialBox, wakeupBox, disconnectBox, livePatchBox, sameChunkRelay],
        seedStorage: (storage) => {
          for (const hostRef of [happyRelay, wakeupBox, disconnectBox, sameChunkRelay]) {
            seedCache(storage, hostRef, 10_000, FAMILY_ORIGIN);
          }
          seedCache(storage, partialBox, 10_000, RECENT_ORIGIN);
          seedCache(storage, livePatchBox, CACHED_SEQUENCE, RECENT_ORIGIN);
        },
      });

      return story(
        Story.do("set clock to NOW", () => TestClock.setTime(NOW)),
        Story.Relay.linkHost(happyRelay),
        Story.Relay.linkHost(sameChunkRelay),

        Story.do(
          "enforces throughSequence advancement, reference preservation, enrichment immunity, no regression, and authoritative precedence",
          (state) =>
            Effect.gen(function* () {
              const shellHost = yield* installShellHost(state.host(happyRelay), {
                http: "resumable",
              });
              const shellState = yield* registerRelayWithShell(state, happyRelay);

              const first = yield* shellHost.takeSub;
              expect(first.input).toMatchObject({
                afterSequence: 10_000,
                httpSnapshotFallback: true,
                requestCompletionMarker: true,
              });
              const initialSnapshot = yield* currentSnapshot(shellState);
              expect(initialSnapshot.snapshotSequence).toBe(10_000);

              first.send(enrichmentItem(initialSnapshot, 10_900));
              yield* TestClock.adjust("1 millis");
              expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");
              expect((yield* currentSnapshot(shellState)).snapshotSequence).toBe(10_000);

              const savesBefore = state.storage.counters.shellSaves;
              first.send(synchronizedItem(10_900));
              const syncedSnapshot = Option.getOrThrow(
                (yield* awaitLiveAt(shellState, 10_900)).snapshot,
              );
              expect(syncedSnapshot.projects).toBe(initialSnapshot.projects);
              expect(syncedSnapshot.threads).toBe(initialSnapshot.threads);
              expect(syncedSnapshot.archivedThreads).toBe(initialSnapshot.archivedThreads);
              yield* TestClock.adjust("10 seconds");
              expect(state.storage.counters.shellSaves).toBe(savesBefore);

              yield* reconnectAfterDrop(state, happyRelay, 2);
              const second = yield* shellHost.takeSub;
              expect(second.input).toMatchObject({
                afterSequence: 10_900,
                httpSnapshotFallback: true,
              });
              second.send(
                threadUpdated(10_950, { title: "Updated during replay" }),
                synchronizedItem(11_001),
              );
              const bundledSnapshot = Option.getOrThrow(
                (yield* awaitLiveAt(shellState, 11_001)).snapshot,
              );
              expect(bundledSnapshot.threads[0]?.title).toBe("Updated during replay");

              yield* reconnectAfterDrop(state, happyRelay, 3);
              const third = yield* shellHost.takeSub;
              expect(third.input).toMatchObject({ afterSequence: 11_001 });
              third.send(synchronizedItem(10_500));
              expect(Option.getOrThrow((yield* awaitLiveAt(shellState, 11_001)).snapshot)).toBe(
                bundledSnapshot,
              );

              // Authoritative snapshot suppresses higher throughSequence both across chunks and within one chunk.
              yield* reconnectAfterDrop(state, happyRelay, 4);
              const fourth = yield* shellHost.takeSub;
              fourth.send(
                snapshotItem(11_500, { threads: [{ ...v2ThreadShell, title: "Midstream" }] }),
              );
              yield* Story.awaitRef(shellState, (s) =>
                Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 11_500),
              );
              fourth.send(synchronizedItem(11_900));
              expect(
                Option.getOrThrow((yield* awaitLiveAt(shellState, 11_500)).snapshot).threads[0]
                  ?.title,
              ).toBe("Midstream");
              fourth.send(threadUpdated(11_501, { title: "Live after midstream" }));
              expect(
                Option.getOrThrow((yield* awaitLiveAt(shellState, 11_501)).snapshot).threads[0]
                  ?.title,
              ).toBe("Live after midstream");

              yield* reconnectAfterDrop(state, happyRelay, 5);
              const fifth = yield* shellHost.takeSub;
              fifth.send(
                snapshotItem(11_700, {
                  threads: [{ ...v2ThreadShell, title: "Authoritative rewind" }],
                }),
                synchronizedItem(11_900),
              );
              expect(
                Option.getOrThrow((yield* awaitLiveAt(shellState, 11_700)).snapshot).threads[0]
                  ?.title,
              ).toBe("Authoritative rewind");
            }),
        ),

        Story.Client.registerBearer(partialBox, { bearerToken: "partial-token" }),
        Story.Client.awaitConnected(partialBox, { minGeneration: 1 }),
        Story.do(
          "stops partial replay at applied delta and drops stale buffered throughSequence on wakeup and disconnect",
          (state) =>
            Effect.gen(function* () {
              const partialShell = yield* installShellHost(state.host(partialBox));
              const partialState = yield* startShellState(state, partialBox);
              const partialSub = yield* partialShell.takeSub;
              partialSub.send(threadUpdated(10_100, { title: "Partial" }));
              yield* Story.awaitRef(partialState, (s) =>
                Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 10_100),
              );
              partialSub.die("replay failed mid-stream");
              yield* Story.awaitRef(partialState, (s) => Option.isSome(s.error));
              yield* TestClock.adjust("250 millis");
              const retrySub = yield* partialShell.takeSub;
              expect(retrySub.input).toMatchObject({
                afterSequence: 10_100,
                httpSnapshotFallback: true,
              });
              retrySub.send(synchronizedItem());
              yield* awaitLiveAt(partialState, 10_100);

              const wakeupHost = state.host(wakeupBox);
              const wakeupGate = yield* Deferred.make<void>();
              wakeupHost.setDeferInitialConfig(wakeupGate);
              const wakeupShell = yield* installShellHost(wakeupHost);
              yield* Story.Client.registerBearer(wakeupBox, { bearerToken: "wakeup-token" }).run(
                state,
              );
              const wakeupState = yield* startShellState(state, wakeupBox);
              const oldAttempt = yield* wakeupShell.takeSub;
              oldAttempt.send(synchronizedItem(12_900));
              yield* TestClock.adjust("1 millis");
              expect((yield* currentSnapshot(wakeupState)).snapshotSequence).toBe(10_000);

              const wakeupHistory = yield* watchShellUntil(
                wakeupState,
                (entry) => entry.status === "live" && entry.sequence === 10_200,
              );
              yield* state.platform.emitWakeup("application-active");
              const newAttempt = yield* wakeupShell.takeSub;
              expect(newAttempt.socket).toBe(oldAttempt.socket);
              expect(newAttempt.request.id).not.toBe(oldAttempt.request.id);
              expect(newAttempt.input).toMatchObject({ afterSequence: 10_000 });

              yield* Deferred.succeed(wakeupGate, undefined);
              yield* state.awaitState(wakeupBox.environmentId, (s) => s.phase === "connected");
              newAttempt.send(synchronizedItem(10_200));
              expect(
                Array.from(yield* Fiber.join(wakeupHistory)).some(
                  (entry) => entry.sequence === 12_900,
                ),
              ).toBe(false);

              const disconnectHost = state.host(disconnectBox);
              const disconnectGate = yield* Deferred.make<void>();
              disconnectHost.setDeferInitialConfig(disconnectGate);
              const disconnectShell = yield* installShellHost(disconnectHost);
              yield* Story.Client.registerBearer(disconnectBox, {
                bearerToken: "disc-token",
              }).run(state);
              const disconnectState = yield* startShellState(state, disconnectBox);
              (yield* disconnectShell.takeSub).send(synchronizedItem(10_900));
              yield* TestClock.adjust("1 millis");

              const disconnectHistory = yield* watchShellUntil(
                disconnectState,
                (entry) => entry.status === "live" && entry.sequence === 10_300,
              );
              disconnectHost.dropSockets({ code: 1012 });
              yield* Story.awaitRef(disconnectState, (s) => s.status === "cached");
              yield* Deferred.succeed(disconnectGate, undefined);
              yield* TestClock.adjust("1 millis");
              expect((yield* currentSnapshot(disconnectState)).snapshotSequence).toBe(10_000);

              disconnectHost.setDeferInitialConfig(null);
              yield* TestClock.adjust("3 seconds");
              yield* state.awaitState(disconnectBox.environmentId, (s) => s.phase === "connected");
              const reconnectedSub = yield* disconnectShell.takeSub;
              expect(reconnectedSub.input).toMatchObject({ afterSequence: 10_000 });
              reconnectedSub.send(synchronizedItem(10_300));
              const disconnectEvents = Array.from(yield* Fiber.join(disconnectHistory));
              expect(disconnectEvents.some((entry) => entry.sequence === 10_900)).toBe(false);
              expect(disconnectEvents.slice(0, -1).some((entry) => entry.status === "live")).toBe(
                false,
              );
            }),
        ),

        Story.Client.registerBearer(livePatchBox, { bearerToken: "patch-token" }),
        Story.Client.awaitConnected(livePatchBox, { minGeneration: 1 }),
        Story.do(
          "ignores stale absent patches, reloads HTTP on missing active thread.patched, and invalidates same-chunk batches",
          (state) =>
            Effect.gen(function* () {
              const liveShell = yield* installShellHost(state.host(livePatchBox), {
                http: "snapshot",
              });
              const liveState = yield* startShellState(state, livePatchBox);
              const initial = yield* liveShell.takeSub;
              initial.send(synchronizedItem());
              yield* awaitLiveAt(liveState, CACHED_SEQUENCE);
              expect(liveShell.httpQueries).toHaveLength(0);

              initial.send(
                threadPatched(CACHED_SEQUENCE, "thread-missing", { title: "Stale ghost" }),
                threadPatched(CACHED_SEQUENCE + 1, v2ThreadShell.id, { title: "Patched title" }),
              );
              const patchedState = yield* awaitLiveAt(liveState, CACHED_SEQUENCE + 1);
              expect(Option.getOrThrow(patchedState.snapshot).threads[0]?.title).toBe(
                "Patched title",
              );
              expect(liveShell.httpQueries).toHaveLength(0);
              expect(liveShell.allSubs).toHaveLength(1);

              initial.send(
                threadPatched(CACHED_SEQUENCE + 2, "thread-missing", { title: "Missing target" }),
                { kind: "cursor", sequence: CACHED_SEQUENCE + 3 },
              );
              const reloaded = yield* liveShell.takeSub;
              expect(reloaded.input).toEqual({
                afterSequence: HTTP_SEQUENCE,
                knownProjectIdentities: "identities-1",
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              expect(liveShell.httpQueries).toEqual([
                { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
              ]);
              reloaded.send(synchronizedItem());
              expect((yield* awaitLiveAt(liveState, HTTP_SEQUENCE)).generation).toBeGreaterThan(
                patchedState.generation,
              );

              const reloadGate = yield* Deferred.make<void>();
              const reloadStarted = yield* Deferred.make<void>();
              const reloadQueries: Array<RecordedHttpShellQuery> = [];
              const chunkShell = yield* installShellHost(state.host(sameChunkRelay), {
                http: (query) =>
                  query.resumeFrom !== undefined
                    ? Response.json({ resumable: true })
                    : Effect.gen(function* () {
                        reloadQueries.push(query);
                        yield* Deferred.succeed(reloadStarted, undefined);
                        yield* Deferred.await(reloadGate);
                        return httpShellJson(
                          { ...v2ShellSnapshot, snapshotSequence: 12_000 },
                          "identities-reload",
                        );
                      }),
              });
              yield* Story.Client.registerRelay(sameChunkRelay).run(state);
              const chunkState = yield* startShellState(state, sameChunkRelay);
              yield* state.awaitState(sameChunkRelay.environmentId, (s) => s.phase === "connected");

              const chunkInitial = yield* chunkShell.takeSub;
              expect(chunkInitial.input).toMatchObject({
                afterSequence: 10_000,
                httpSnapshotFallback: true,
                ...SHELL_WIRE_FLAGS,
              });
              chunkInitial.send(
                threadUpdated(10_050, { title: "Should not commit before missing patch" }),
                threadPatched(10_100, "thread-missing-in-replay", {
                  title: "Missing during replay",
                }),
                synchronizedItem(10_900),
              );
              yield* Deferred.await(reloadStarted);
              expect(reloadQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);

              chunkInitial.send(synchronizedItem(11_500));
              yield* TestClock.adjust("1 millis");
              const beforeReload = yield* SubscriptionRef.get(chunkState);
              expect(beforeReload.status).toBe("synchronizing");
              expect(Option.getOrThrow(beforeReload.snapshot).snapshotSequence).toBe(10_000);
              expect(Option.getOrThrow(beforeReload.snapshot).threads[0]?.title).toBe(
                v2ThreadShell.title,
              );

              yield* Deferred.succeed(reloadGate, undefined);
              const chunkReloaded = yield* chunkShell.takeSub;
              expect(chunkReloaded.input).toMatchObject({
                afterSequence: 12_000,
                knownProjectIdentities: "identities-reload",
                ...FAMILY_FLAGS,
                ...SHELL_WIRE_FLAGS,
                requestCompletionMarker: true,
              });
              expect(chunkReloaded.input).not.toHaveProperty("httpSnapshotFallback");
              chunkReloaded.send(synchronizedItem());
              yield* awaitLiveAt(chunkState, 12_000);
            }),
        ),
      );
    },
  );
});
