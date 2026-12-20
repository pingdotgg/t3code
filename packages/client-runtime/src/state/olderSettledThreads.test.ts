import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ProjectId,
  ThreadId,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import { applyShellStreamEvent, type ShellStreamEvent } from "./shellReducer.ts";
import {
  createOlderSettledThreadAtoms,
  isListedSettledThread,
  settledShelfFrontier,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledPages,
} from "./olderSettledThreads.ts";

const DAY = 24 * 60 * 60 * 1000;
const environmentId = EnvironmentId.make("env-a");
const project = ProjectId.make("project-a");
const before = DateTime.formatIso(DateTime.makeUnsafe(50 * DAY));
const older: OlderSettled = {
  before,
  beforeMs: 50 * DAY,
  counts: new Map([[project, 3]]),
};

const row = (
  id: string,
  input: {
    readonly settledDay?: number;
    readonly createdDay?: number;
    readonly subagent?: boolean;
  },
) =>
  ({
    id: ThreadId.make(id),
    projectId: project,
    lineage: {
      parentThreadId: input.subagent === true ? ThreadId.make("parent") : null,
      relationshipToParent: input.subagent === true ? "subagent" : null,
      rootThreadId: ThreadId.make(id),
    },
    settledOverride: input.settledDay === undefined ? null : "settled",
    settledAt: input.settledDay === undefined ? null : DateTime.makeUnsafe(input.settledDay * DAY),
    createdAt: DateTime.makeUnsafe((input.createdDay ?? 1) * DAY),
  }) as unknown as OrchestrationV2ThreadShell;

describe("settled shelf listing", () => {
  const pages = (frontier: OlderSettledPages["frontier"]): OlderSettledPages => ({
    reads: [],
    frontier,
    status: "ready",
  });
  const at = (day: number) => DateTime.formatIso(DateTime.makeUnsafe(day * DAY));

  it("lists rows at or above the highest frontier still loading", () => {
    // No page yet: the cut is the frontier, so only rows newer than it list.
    const one = settledShelfFrontier([{ older, pages: pages({ settledAt: before }) }]);
    expect(isListedSettledThread(row("recent", { settledDay: 60 }), one)).toBe(true);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), one)).toBe(false);
    // A row that became older inside the loaded range lists at its place.
    const loaded = settledShelfFrontier([{ older, pages: pages({ settledAt: at(20) }) }]);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), loaded)).toBe(true);
    expect(isListedSettledThread(row("older", { settledDay: 10 }), loaded)).toBe(false);
    // All loaded, or a shell that keeps every settled thread: everything lists.
    expect(settledShelfFrontier([{ older, pages: pages(null) }])).toBeNull();
    expect(settledShelfFrontier([{ older: null, pages: pages(null) }])).toBeNull();
  });
});

it("counts older threads the client does not hold, once", () => {
  const local = [
    // Kept by the snapshot (snoozed) and loaded by a page: the server counts both.
    { source: row("snoozed-old", { settledDay: 10 }), environmentId },
    { source: row("paged-old", { settledDay: 20 }), environmentId },
    { source: row("recent", { settledDay: 60 }), environmentId },
  ];
  const olderSettled = () => older;
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: local,
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: [ProjectId.make("other")] }],
      threads: local,
    }),
  ).toBe(0);
  // Two projects in one environment: each subtracts only its own loaded rows.
  const other = ProjectId.make("project-b");
  const twoProjects = (): OlderSettled => ({
    ...older,
    counts: new Map([
      [project, 10],
      [other, 10],
    ]),
  });
  expect(
    unloadedOlderSettledCount({
      olderSettled: twoProjects,
      scopes: [{ environmentId, projectIds: [project, other] }],
      threads: [
        { source: row("a-old", { settledDay: 10 }), environmentId },
        { source: { ...row("b-old", { settledDay: 10 }), projectId: other }, environmentId },
      ],
    }),
  ).toBe(18);
});

describe("wantedOlderSettledPages", () => {
  const otherEnvironment = EnvironmentId.make("env-b");
  const full = (settledAt: string): OlderSettledPages => ({
    reads: [],
    frontier: { settledAt, threadId: ThreadId.make("t") },
    status: "ready",
  });
  const wanted = (input: {
    readonly requested?: ReadonlyMap<EnvironmentId, number>;
    readonly environments: ReadonlyMap<EnvironmentId, { readonly pages: OlderSettledPages }>;
    readonly listed: number;
    readonly visible: number;
  }) =>
    wantedOlderSettledPages({
      requested: input.requested ?? new Map(),
      environments: new Map(
        [...input.environments].map(([id, { pages }]) => [id, { older, pages }] as const),
      ),
      listedCount: input.listed,
      visibleCount: input.visible,
    });

  it("reads the next page of the environment holding the shelf back", () => {
    const environments = new Map([
      [environmentId, { pages: full("2026-01-10T00:00:00.000Z") }],
      [otherEnvironment, { pages: full("2026-01-20T00:00:00.000Z") }],
    ]);
    expect(wanted({ environments, listed: 9, visible: 10 })).toEqual(
      new Map([[otherEnvironment, 1]]),
    );
    // A deleted row drops the listed count again.
    expect(
      wanted({ requested: new Map([[environmentId, 1]]), environments, listed: 34, visible: 35 }),
    ).toEqual(
      new Map([
        [environmentId, 1],
        [otherEnvironment, 1],
      ]),
    );
  });

  it("waits for pending pages and stops at a short page or a closed shelf", () => {
    const one = (pages: OlderSettledPages) => new Map([[environmentId, { pages }]]);
    const pending = { ...full(before), status: "pending" as const };
    const requested = new Map([[environmentId, 1]]);
    expect(wanted({ requested, environments: one(pending), listed: 0, visible: 10 })).toBe(
      requested,
    );
    const done = { ...full(before), frontier: null };
    expect(wanted({ requested, environments: one(done), listed: 3, visible: 10 })).toBe(requested);
    expect(wanted({ requested, environments: one(full(before)), listed: 10, visible: 10 })).toBe(
      requested,
    );
    expect(wanted({ requested, environments: one(full(before)), listed: 0, visible: 0 })).toBe(
      requested,
    );
  });
});

const TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Older settled environment",
  httpBaseUrl: "https://older.example.test",
  wsBaseUrl: "wss://older.example.test",
});

// The atoms over a fake connected environment whose `getOlderSettledThreads` and `searchThreads`
// take their replies, in order, from `replies`.
const makeAtoms = Effect.fn(function* () {
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<
        OrchestrationV2OlderSettledThreadsPage | OrchestrationV2SearchThreadsResult,
        OrchestrationV2GetShellSnapshotError
      >
    >();
  const requests: unknown[] = [];
  // Each request, with a signal for when its read is stopped.
  const requestLog = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly stopped: Deferred.Deferred<void>;
  }>();
  const reply = (input: unknown) =>
    Effect.gen(function* () {
      requests.push(input);
      const stopped = yield* Deferred.make<void>();
      yield* Queue.offer(requestLog, { input, stopped });
      return yield* Effect.flatten(Queue.take(replies)).pipe(
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    });
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: reply,
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: reply,
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({} as never),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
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
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      // The test's clock, so the count re-read's wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
    AsyncResult.success(EMPTY_SHELL_STATE),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return {
    replies,
    requests,
    requestLog,
    atoms: createOlderSettledThreadAtoms(runtime, () => shellState),
    registry,
    setShell: (state: Partial<EnvironmentShellState>) =>
      registry.set(shellState, AsyncResult.success({ ...EMPTY_SHELL_STATE, ...state })),
    // The first value that passes, from a subscription.
    until: <A>(atom: Atom.Atom<A>, done: (value: A) => boolean) =>
      AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const shellSnapshot = (input: {
  readonly sequence: number;
  readonly asOfSequence: number;
  readonly count: number;
}) =>
  Option.some({
    schemaVersion: 1,
    snapshotSequence: input.sequence,
    projects: [],
    threads: [row("recent", { settledDay: 60 })],
    archivedThreads: [],
    olderSettled: {
      before,
      asOfSequence: input.asOfSequence,
      counts: [{ projectId: project, count: input.count }],
    },
  } as unknown as OrchestrationV2ShellSnapshot);

// A live shell over `threads`, cut at day 50 with the snapshot's count of 30.
const liveSnapshot = (threads: ReadonlyArray<OrchestrationV2ThreadShell>, sequence = 3) =>
  ({
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects: [],
    threads,
    archivedThreads: [],
    olderSettled: { before, asOfSequence: 3, counts: [{ projectId: project, count: 30 }] },
  }) as unknown as OrchestrationV2ShellSnapshot;

const patched = (
  threadId: string,
  sequence: number,
  patch: Record<string, unknown>,
): ShellStreamEvent =>
  ({
    kind: "thread.patched",
    sequence,
    location: "active",
    threadId: ThreadId.make(threadId),
    patch,
  }) as unknown as ShellStreamEvent;

describe("createOlderSettledThreadAtoms", () => {
  it.effect("reads pages in order until a short one, and retries a failed page", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const scope = { environmentId, projectIds: null };
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });

      // A cached shell holds no other environment back: nothing can load yet.
      setShell({ snapshot });
      expect(registry.get(atoms.pagesAtom(scope, 1))).toEqual({
        reads: [],
        frontier: null,
        status: "ready",
      });

      setShell({ snapshot, generation: 1 });
      expect(registry.get(atoms.pagesAtom(scope, 0)).frontier).toEqual({ settledAt: before });
      const full = Array.from({ length: 25 }, (_, index) =>
        row(`full-${String(index).padStart(2, "0")}`, { settledDay: 40 - index }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full, counts: [] }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 3,
          threads: [row("short", { settledDay: 10 })],
          counts: [],
        }),
      );
      const twoPages = atoms.pagesAtom(scope, 2);
      registry.mount(twoPages);
      const done = yield* until(twoPages, (pages) => pages.reads.length === 2);
      expect(done.frontier).toBeNull();
      expect(done.status).toBe("ready");
      // The second page continues from the first page's last row.
      expect(requests).toEqual([
        { before: { settledAt: before }, limit: 25, compactShell: true, compactIds: true },
        {
          before: { settledAt: DateTime.formatIso(full[24]!.settledAt!), threadId: full[24]!.id },
          limit: 25,
          compactShell: true,
          compactIds: true,
        },
      ]);

      // A new snapshot reads again; a failed page shows until a retry reads it.
      const onePage = atoms.pagesAtom(scope, 1);
      registry.mount(onePage);
      setShell({ snapshot, generation: 2 });
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      expect((yield* until(onePage, (pages) => pages.status === "failed")).frontier).toEqual({
        settledAt: before,
      });
      atoms.retryPages(registry, scope, 1);
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full.slice(0, 3), counts: [] }),
      );
      const retried = yield* until(onePage, (pages) => pages.status === "ready");
      expect(retried.reads).toHaveLength(1);
      expect(retried.frontier).toBeNull();
    }),
  );

  it.effect("searches read once per generation, and nothing before the first snapshot", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });
      const input = { query: "old", olderSettledBefore: before, titlesOnly: true };
      const search = atoms.searchAtom(environmentId, input);

      // That snapshot would drop the rows: loading while it is on its way, idle while offline.
      setShell({ snapshot, status: "synchronizing" });
      registry.mount(search);
      expect(registry.get(search).waiting).toBe(true);
      setShell({ snapshot, status: "cached" });
      expect(registry.get(search).waiting).toBe(false);

      const found = { matches: [], snapshotSequence: 3, threads: [row("old", { settledDay: 9 })] };
      setShell({ snapshot, status: "live", generation: 1 });
      yield* Queue.offer(replies, Effect.succeed(found));
      yield* until(search, AsyncResult.isSuccess);
      // A new snapshot reads the rows again.
      setShell({ snapshot, status: "live", generation: 2 });
      yield* Queue.offer(replies, Effect.succeed({ ...found, snapshotSequence: 8 }));
      yield* until(
        search,
        (result) => AsyncResult.getOrElse(result, () => null)?.snapshotSequence === 8,
      );
      expect(requests).toEqual([input, input]);
    }),
  );
  it.effect("skips rebuilding the count key for single-row patches that keep it", () =>
    Effect.gen(function* () {
      const { atoms, registry, setShell } = yield* makeAtoms();
      let lineageReads = 0;
      const watched = (thread: OrchestrationV2ThreadShell) => {
        const { lineage } = thread;
        return Object.defineProperty({ ...thread }, "lineage", {
          enumerable: true,
          get: () => {
            lineageReads += 1;
            return lineage;
          },
        });
      };
      const threads = [
        row("running", { createdDay: 60 }),
        row("pre-cut-active", { createdDay: 10 }),
        ...Array.from({ length: 20 }, (_, index) =>
          watched(row(`old-${index}`, { settledDay: 9 })),
        ),
        ...Array.from({ length: 20 }, (_, index) =>
          watched(row(`new-${index}`, { createdDay: 70 })),
        ),
      ];
      let snapshot = liveSnapshot(threads);
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      const olderSettled = atoms.olderSettledAtom(environmentId);
      const first = registry.get(olderSettled);
      lineageReads = 0;
      for (let tick = 0; tick < 20; tick += 1) {
        const threadId = tick % 2 === 0 ? "running" : "pre-cut-active";
        snapshot = applyShellStreamEvent(
          snapshot,
          patched(threadId, 4 + tick, { itemCount: tick }),
        );
        setShell({ snapshot: Option.some(snapshot), generation: 1 });
        expect(registry.get(olderSettled)).toBe(first);
      }
      expect(lineageReads, "rows re-read to rebuild the older settled count key").toBe(0);
    }),
  );

  it.effect("re-reads counts on the same transitions as a full key rebuild", () =>
    Effect.gen(function* () {
      // `fast` sees the reducer's arrays; `full` gets copies, which carry no replacement record.
      const fast = yield* makeAtoms();
      const full = yield* makeAtoms();
      const other = ProjectId.make("project-b");
      let snapshot = liveSnapshot([
        row("running", { createdDay: 60 }),
        row("pre-cut", { createdDay: 10 }),
        row("old", { settledDay: 9 }),
        row("at-cut", { createdDay: 50 }),
      ]);
      let generation = 1;
      let removedAt: ReadonlyMap<ThreadId, number> = new Map();
      let replyCount = 100;
      const show = () => {
        fast.setShell({ snapshot: Option.some(snapshot), generation, removedAt });
        full.setShell({
          snapshot: Option.some({ ...snapshot, threads: [...snapshot.threads] }),
          generation,
          removedAt,
        });
      };
      show();
      const values = [fast, full].map(({ atoms, registry }) => {
        const atom = atoms.olderSettledAtom(environmentId);
        registry.mount(atom);
        return { atom, registry, value: registry.get(atom) };
      });
      // Both atoms ask for counts, or neither does, and return equal values.
      const step = Effect.fn(function* (expectRead: boolean) {
        const requested = fast.requests.length;
        show();
        yield* TestClock.adjust("500 millis");
        replyCount += 1;
        for (const [index, atoms] of [fast, full].entries()) {
          const entry = values[index]!;
          if (expectRead) {
            yield* Queue.take(atoms.requestLog);
            yield* Queue.offer(
              atoms.replies,
              Effect.succeed({
                snapshotSequence: 3,
                threads: [],
                counts: [{ projectId: project, count: replyCount }],
              }),
            );
            entry.value = yield* atoms.until(
              entry.atom,
              (value) => value?.counts.get(project) === replyCount,
            );
          } else {
            yield* Effect.yieldNow;
            entry.value = entry.registry.get(entry.atom);
          }
        }
        expect(fast.requests).toHaveLength(requested + (expectRead ? 1 : 0));
        expect(full.requests).toEqual(fast.requests);
        expect(values[0]!.value).toEqual(values[1]!.value);
      });
      let sequence = 4;
      const patch = (threadId: string, fields: Record<string, unknown>) => {
        snapshot = applyShellStreamEvent(snapshot, patched(threadId, sequence, fields));
        sequence += 1;
      };

      const fromSnapshot = values[0]!.value;
      patch("running", { itemCount: 1 });
      yield* step(false);
      expect(values[0]!.value).toBe(fromSnapshot);
      patch("pre-cut", { itemCount: 1 });
      yield* step(false);
      expect(values[0]!.value).toBe(fromSnapshot);
      // Settling a pre-cut thread before the cut moves it into the older set.
      patch("pre-cut", { settledOverride: "settled", settledAt: DateTime.makeUnsafe(20 * DAY) });
      yield* step(true);
      // Unsettling it returns to the snapshot's key and counts.
      patch("pre-cut", { settledOverride: null, settledAt: null });
      yield* step(false);
      expect(values[0]!.value).toBe(fromSnapshot);
      // A thread created exactly at the cut settling after it stays out of the key.
      patch("at-cut", { settledOverride: "settled", settledAt: DateTime.makeUnsafe(60 * DAY) });
      yield* step(false);
      patch("old", { projectId: other });
      yield* step(true);
      patch("old", { delegatedFrom: { threadId: ThreadId.make("parent") } });
      yield* step(true);
      patch("old", {
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("old"),
        },
      });
      yield* step(true);
      removedAt = new Map([[ThreadId.make("gone"), sequence]]);
      yield* step(true);
      // A multi-row batch has no replacement record, so it rebuilds; here the key holds.
      snapshot = { ...snapshot, threads: [...snapshot.threads] };
      yield* step(false);
      // A reconnect's snapshot reuses the rows and starts from its own counts.
      generation = 2;
      removedAt = new Map();
      snapshot = { ...snapshot, snapshotSequence: 3 };
      yield* step(false);
      patch("running", { itemCount: 2 });
      yield* step(false);
      expect(fast.requests).toHaveLength(5);
    }),
  );
});
