import { expect, it } from "@effect/vitest";
import {
  type EnvironmentId,
  EnvironmentId as makeEnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type FleetInvokeInput,
  DEFAULT_HOME_ID,
  type HomeWatchSet,
  type HomeWatch,
  type HomeWatchEvent,
  HomeUnavailableError,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadListItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FleetBroker from "./FleetBroker.ts";
import { FleetService } from "./FleetServiceTag.ts";
import * as HomeService from "./HomeService.ts";
import * as HomeWatcher from "./HomeWatcher.ts";

const hub = makeEnvironmentId.make("hub");
const studio = makeEnvironmentId.make("studio");
const home = ThreadId.make("home:current");

/** What an environment knows about a thread: its list row plus the detail only a read carries. */
type Thread = OrchestratorMcpThreadListItem & {
  readonly archived: boolean;
  readonly pendingRequestCount: number;
};

const item = (threadId: string, overrides: Partial<Thread> = {}): Thread => ({
  threadId: ThreadId.make(threadId),
  projectId: ProjectId.make("project"),
  title: `Thread ${threadId}`,
  createdBy: "agent",
  creationSource: "mcp",
  status: "running",
  latestRunId: RunId.make("r1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  parentThreadId: null,
  relationshipToParent: null,
  itemCount: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archived: false,
  pendingRequestCount: 0,
  ...overrides,
});

const completed = (threadId: string, run: string) =>
  item(threadId, { status: "completed", latestRunId: RunId.make(run) });

const asking = (threadId: string) => item(threadId, { status: "waiting", pendingRequestCount: 1 });

const watch = (
  environmentId: EnvironmentId,
  threadId: string,
  reason: HomeWatch["reason"] = "requested",
): HomeWatch => ({ environmentId, threadId: ThreadId.make(threadId), reason });

const settings = (watches: ReadonlyArray<HomeWatch>, watchAll = false): HomeWatchSet => ({
  threadId: home,
  watchAll,
  watches,
});

const key = (threadId: string, environmentId = hub) =>
  HomeWatcher.watchKey(environmentId, threadId);

/** A thread read by id, or found in a list when `ended` stays false. */
const seen = (
  thread: Thread,
  options: {
    readonly pending?: "question" | "approval" | undefined;
    readonly ended?: boolean;
    readonly environmentId?: EnvironmentId;
  } = {},
): readonly [string, HomeWatcher.ThreadRead] => [
  key(thread.threadId, options.environmentId),
  {
    kind: "seen",
    ended: options.ended ?? false,
    sighting: {
      environmentId: options.environmentId ?? hub,
      threadId: thread.threadId,
      title: thread.title,
      status: thread.status,
      latestRunId: thread.latestRunId,
      pending: options.pending,
    },
  },
];
const gone = (threadId: string): readonly [string, HomeWatcher.ThreadRead] => [
  key(threadId),
  { kind: "gone" },
];
const unread = (threadId: string): readonly [string, HomeWatcher.ThreadRead] => [
  key(threadId),
  { kind: "unread" },
];

/** Passes over one Home, each starting from the state the last one left. */
const watcher = (known: ReadonlyArray<HomeWatch>) => {
  let previous: ReadonlyMap<string, HomeWatcher.WatchedThreadState> = new Map();
  const knownWatchKeys = new Set(
    known.map((w) => HomeWatcher.watchKey(w.environmentId, w.threadId)),
  );
  return (input: {
    readonly home: HomeWatchSet;
    readonly reads: ReadonlyArray<readonly [string, HomeWatcher.ThreadRead]>;
    /** The environments whose list was read; none by default. */
    readonly listed?: ReadonlyArray<EnvironmentId>;
  }) => {
    const result = HomeWatcher.diffWatchedThreads({
      previous,
      knownWatchKeys,
      labelFor: () => undefined,
      home: input.home,
      reads: new Map(input.reads),
      listed: new Set(input.listed ?? []),
    });
    previous = result.next;
    return result.events.map(({ kind, threadId }) => `${kind}:${threadId}`);
  };
};

it("baselines a first sighting and reports each completed run once", () => {
  const watches = [watch(hub, "a")];
  const pass = watcher(watches);
  const run = (thread: Thread) => pass({ home: settings(watches), reads: [seen(thread)] });
  expect(run(completed("a", "r1"))).toEqual([]);
  expect(run(completed("a", "r1"))).toEqual([]);
  expect(run(item("a", { latestRunId: RunId.make("r2") }))).toEqual([]);
  expect(run(completed("a", "r2"))).toEqual(["completed:a"]);
  expect(run(completed("a", "r2"))).toEqual([]);
  expect(run(completed("a", "r3"))).toEqual(["completed:a"]);
});

it("reports a failed run, and a failure of the next run again", () => {
  const watches = [watch(hub, "a")];
  const pass = watcher(watches);
  const run = (thread: Thread) => pass({ home: settings(watches), reads: [seen(thread)] });
  expect(run(item("a"))).toEqual([]);
  expect(run(item("a", { status: "failed" }))).toEqual(["failed:a"]);
  expect(run(item("a", { status: "failed" }))).toEqual([]);
  expect(run(item("a", { status: "failed", latestRunId: RunId.make("r2") }))).toEqual(["failed:a"]);
});

it("wakes for a waiting thread only when it has a pending request", () => {
  const watches = [watch(hub, "a"), watch(hub, "b")];
  const pass = watcher(watches);
  const waiting = (
    a: "question" | "approval" | undefined,
    b: "question" | "approval" | undefined = undefined,
  ) =>
    pass({
      home: settings(watches),
      reads: [
        seen(item("a", { status: "waiting" }), { pending: a }),
        seen(item("b", { status: "waiting" }), { pending: b }),
      ],
    });
  expect(pass({ home: settings(watches), reads: [seen(item("a")), seen(item("b"))] })).toEqual([]);
  // b waits on background work; a asks a question.
  expect(waiting("question")).toEqual(["question:a"]);
  expect(waiting("question")).toEqual([]);
  // The same run then needs an approval: a new kind fires again.
  expect(waiting("approval")).toEqual(["approval:a"]);
  // b's background work finishes, then it asks for something.
  expect(waiting("approval", "question")).toEqual(["question:b"]);
});

it("ends a watch only from the thread's own read, after any wake-up the same read earned", () => {
  const watches = ["a", "b", "c", "d", "e"].map((id) => watch(hub, id));
  const pass = watcher(watches);
  const run = (...reads: ReadonlyArray<readonly [string, HomeWatcher.ThreadRead]>) =>
    pass({ home: settings(watches), reads });
  const quiet = watches.map((w) => seen(item(w.threadId)));
  expect(run(...quiet)).toEqual([]);
  expect(
    run(
      // Completed, then settled before the next look.
      seen(completed("a", "r1"), { ended: true }),
      // Archived without being settled.
      seen(item("b"), { ended: true }),
      gone("c"),
      unread("d"),
      // Absent from the pass altogether, as when a peer was slow.
    ),
  ).toEqual(["completed:a", "ended:a", "ended:b", "ended:c"]);
  // d and e were not read, so the baseline they hold still makes this a completion.
  expect(run(seen(completed("d", "r1")), seen(completed("e", "r1")))).toEqual([
    "completed:d",
    "completed:e",
  ]);
});

it("compares a launch watch added after start-up with an empty state", () => {
  const launched = watch(hub, "new", "launched");
  const requested = watch(hub, "later", "requested");
  const pass = watcher([]);
  const run = (...reads: ReadonlyArray<readonly [string, HomeWatcher.ThreadRead]>) =>
    pass({ home: settings([launched, requested]), reads });
  // The thread has not arrived yet, which is not an end.
  expect(run(gone("new"), gone("later"))).toEqual([]);
  // Home's launch finished before the first look; a requested watch only baselines.
  expect(run(seen(completed("new", "r1")), seen(completed("later", "r1")))).toEqual([
    "completed:new",
  ]);
  expect(run(seen(completed("new", "r1")), seen(completed("later", "r1")))).toEqual([]);
  // A thread that was settled before the watch arrived ends it.
  expect(
    run(seen(completed("new", "r1")), seen(completed("later", "r1"), { ended: true })),
  ).toEqual(["ended:later"]);
});

it("never reads a Home thread, even one that is watched", () => {
  const watches = [watch(hub, "home:old")];
  const pass = watcher(watches);
  expect(
    pass({ home: settings(watches), reads: [seen(item("home:old"), { ended: true })] }),
  ).toEqual([]);
});

it("with watchAll, baselines every listed thread and drops state when watchAll ends", () => {
  const pass = watcher([]);
  const run = (thread: Thread, watchAll = true) =>
    pass({ home: settings([], watchAll), reads: [seen(thread)], listed: [hub] });
  expect(run(item("a"))).toEqual([]);
  expect(run(completed("a", "r1"))).toEqual(["completed:a"]);
  // Without watchAll or a watch, a is forgotten: seeing it again is a first sighting.
  expect(run(completed("a", "r2"), false)).toEqual([]);
  expect(run(completed("a", "r2"))).toEqual([]);
});

it("with watchAll, keeps a thread a list skipped, and forgets one missing four lists in a row", () => {
  const pass = watcher([]);
  const run = (...reads: ReadonlyArray<readonly [string, HomeWatcher.ThreadRead]>) =>
    pass({ home: settings([], true), reads, listed: [hub] });
  expect(run(seen(item("a")))).toEqual([]);
  for (let miss = 0; miss < 3; miss += 1) expect(run()).toEqual([]);
  expect(run(seen(completed("a", "r1")))).toEqual(["completed:a"]);
  for (let miss = 0; miss < 4; miss += 1) expect(run()).toEqual([]);
  // Forgotten, so a is baselined again rather than reported.
  expect(run(seen(completed("a", "r2")))).toEqual([]);
});

it("with watchAll, an environment whose list failed does not count as missing a thread", () => {
  const pass = watcher([]);
  expect(pass({ home: settings([], true), reads: [seen(item("a"))], listed: [hub] })).toEqual([]);
  for (let pole = 0; pole < 6; pole += 1)
    expect(pass({ home: settings([], true), reads: [] })).toEqual([]);
  expect(
    pass({ home: settings([], true), reads: [seen(completed("a", "r1"))], listed: [hub] }),
  ).toEqual(["completed:a"]);
});

/** What the fleet shows during one pass of the watcher. */
interface Pass {
  readonly threads: ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<Thread>]>;
  /** Environments that never answer, like a half-open peer. */
  readonly hung?: ReadonlyArray<EnvironmentId>;
  /** The hub's threads once its list has served the first page, as when activity shifts the order. */
  readonly afterFirstPage?: ReadonlyArray<Thread>;
}

// The layer, with every collaborator replaced by a small fake of the fleet. The fleet follows a
// script with one entry per pass, so a test never races the watcher's own timer.
const harness = Effect.fn(function* (
  watches: ReadonlyArray<HomeWatch>,
  script: ReadonlyArray<Pass>,
  watchAll = false,
) {
  const settingsContext = yield* Layer.build(
    ServerSettings.layerTest({
      homes: [{ id: DEFAULT_HOME_ID, name: "Home", threadId: home, watchAll, watches }],
    }),
  );
  const serverSettings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
  const attempts = yield* Queue.unbounded<ReadonlyArray<HomeWatchEvent>>();
  const fleet = {
    pass: -1,
    current: new Map<EnvironmentId, ReadonlyArray<Thread>>(),
    requests: new Map<string, { requestIds: Array<string>; approvalRequestIds: Array<string> }>(),
    reportFailures: 0,
  };
  const startPass = Effect.sync(() => {
    fleet.pass += 1;
    fleet.current = new Map(script[Math.min(fleet.pass, script.length - 1)]?.threads);
  });
  const run = (environmentId: EnvironmentId, { request }: FleetInvokeInput) => {
    const pass = script[Math.min(fleet.pass, script.length - 1)];
    const threads = fleet.current.get(environmentId);
    if (pass?.hung?.includes(environmentId)) return Effect.never;
    if (threads === undefined)
      return Effect.fail(
        new OrchestratorMcpFailure({ code: "environment_unavailable", message: "offline" }),
      );
    if (request.op === "threads.list") {
      // As the real list does: unsettled only, archived threads included, an offset cursor.
      const { cursor = 0, limit = 50 } = request.input;
      return Effect.sync(() => {
        const current = threads.filter((t) => !t.settled);
        const page = current.slice(cursor, cursor + limit);
        const next = cursor + page.length;
        if (cursor === 0 && pass?.afterFirstPage !== undefined)
          fleet.current.set(environmentId, pass.afterFirstPage);
        return {
          projectId: null,
          currentThreadId: null,
          threads: page,
          nextCursor: next < current.length ? next : null,
          total: current.length,
        };
      });
    }
    if (request.op === "threads.read") {
      const thread = threads.find((t) => t.threadId === request.input.threadId);
      return thread === undefined
        ? Effect.fail(
            new OrchestratorMcpFailure({ code: "thread_not_found", message: "no such thread" }),
          )
        : Effect.succeed({
            thread: {
              ...thread,
              activeRunId: null,
              titleRegeneration: null,
              branch: null,
              worktreePath: null,
              runCount: 1,
            },
            recentRuns: [],
            items: [],
            nextPosition: null,
            hasMore: false,
          });
    }
    if (request.op === "requests.list") {
      const entry = fleet.requests.get(`${environmentId}:${request.input.threadId}`);
      return Effect.succeed({
        requestIds: entry?.requestIds ?? [],
        approvalRequestIds: entry?.approvalRequestIds ?? [],
      });
    }
    return Effect.die(`unexpected ${request.op}`);
  };
  const layer = HomeWatcher.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          mode: "web",
        } as ServerConfig.ServerConfig["Service"]),
        Layer.mock(HomeService.HomeService)({
          available: true,
          // As the real Home does: a delivered batch ends the watches it names.
          report: ({ events }) =>
            Queue.offer(attempts, events).pipe(
              Effect.flatMap(() => {
                if (fleet.reportFailures === 0) return Effect.void;
                fleet.reportFailures -= 1;
                return Effect.fail(new HomeUnavailableError({ message: "busy" }));
              }),
              Effect.flatMap(() =>
                serverSettings
                  .updateSettings({
                    homes: [
                      {
                        id: DEFAULT_HOME_ID,
                        name: "Home",
                        threadId: home,
                        watchAll,
                        watches: watches.filter(
                          (w) =>
                            !events.some(
                              (e) =>
                                e.kind === "ended" &&
                                e.environmentId === w.environmentId &&
                                e.threadId === w.threadId,
                            ),
                        ),
                      },
                    ],
                  })
                  .pipe(Effect.orDie),
              ),
            ),
        }),
        Layer.succeedContext(settingsContext),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(hub),
          getDescriptor: Effect.succeed({ label: "Hub" } as ExecutionEnvironmentDescriptor),
        }),
        Layer.mock(FleetService)({ execute: (input) => run(hub, input) }),
        Layer.mock(FleetBroker.FleetBroker)({
          // Called once per pass, before any read.
          reach: startPass.pipe(
            Effect.as({
              hostConnected: false,
              environments: [{ environmentId: studio, label: "Studio", connected: true }],
            }),
          ),
          invoke: (environmentId, input) => run(environmentId, input),
        }),
      ),
    ),
  );
  return { layer, fleet, attempts };
});

const summary = (events: ReadonlyArray<HomeWatchEvent>) =>
  events.map((event) => `${event.kind}:${event.threadId}`);

const alone = (...threads: ReadonlyArray<Thread>): Pass => ({ threads: [[hub, threads]] });

it.effect("reads each watched thread by id and reports what changed since the last pass", () =>
  Effect.gen(function* () {
    const watches = [watch(hub, "a"), watch(studio, "b"), watch(hub, "gone")];
    const { layer, fleet, attempts } = yield* harness(watches, [
      {
        threads: [
          [hub, [item("a")]],
          [studio, [item("b")]],
        ],
      },
      {
        threads: [
          [hub, [completed("a", "r1")]],
          [studio, [asking("b")]],
        ],
      },
    ]);
    fleet.requests.set(`${studio}:b`, { requestIds: [], approvalRequestIds: ["req-1"] });
    // Pass one baselines a and b, and ends the watch on a thread that left while the server was down.
    yield* Layer.build(layer);
    expect(yield* Queue.take(attempts)).toEqual([
      { environmentId: hub, environmentLabel: "Hub", threadId: "gone", title: "", kind: "ended" },
    ]);

    yield* TestClock.adjust("15 seconds");
    expect(yield* Queue.take(attempts)).toEqual([
      {
        environmentId: hub,
        environmentLabel: "Hub",
        threadId: "a",
        title: "Thread a",
        kind: "completed",
      },
      {
        environmentId: studio,
        environmentLabel: "Studio",
        threadId: "b",
        title: "Thread b",
        kind: "approval",
      },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("sends a batch again on the next pass when Home could not take it", () =>
  Effect.gen(function* () {
    const { layer, fleet, attempts } = yield* harness([watch(hub, "gone")], [alone()]);
    fleet.reportFailures = 1;
    yield* Layer.build(layer);
    const first = yield* Queue.take(attempts);
    yield* TestClock.adjust("15 seconds");
    expect(yield* Queue.take(attempts)).toEqual(first);
  }).pipe(Effect.scoped),
);

/** 149 other unsettled threads with `target` among them on the second page of 100. */
const crowd = (target: Thread) => {
  const others = Array.from({ length: 149 }, (_, i) => item(`t${i}`));
  return {
    others,
    before: [...others.slice(0, 120), target, ...others.slice(120)],
  };
};

it.effect("keeps a watch when other threads page past it between list reads", () =>
  Effect.gen(function* () {
    const { others, before } = crowd(item("x"));
    // x gets a new message while the first page is read, so it becomes the newest thread.
    const { layer, attempts } = yield* harness(
      [watch(hub, "x")],
      [
        alone(...before),
        { ...alone(...before), afterFirstPage: [item("x"), ...others] },
        alone(completed("x", "r1"), ...others),
      ],
    );
    yield* Layer.build(layer);
    yield* TestClock.adjust("15 seconds");
    yield* TestClock.adjust("15 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:x"]]);
  }).pipe(Effect.scoped),
);

it.effect("with watchAll, a thread a shifting page skipped still reports its completion", () =>
  Effect.gen(function* () {
    const { others, before } = crowd(item("y"));
    const { layer, attempts } = yield* harness(
      [],
      [
        alone(...before),
        { ...alone(...before), afterFirstPage: [item("y"), ...others] },
        alone(completed("y", "r1"), ...others),
      ],
      true,
    );
    yield* Layer.build(layer);
    yield* TestClock.adjust("15 seconds");
    yield* TestClock.adjust("15 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:y"]]);
  }).pipe(Effect.scoped),
);

it.effect("reports a completion before the end when the thread settled between two polls", () =>
  Effect.gen(function* () {
    // a completes, then settles before the next poll, so no unsettled list ever shows it done.
    const { layer, attempts } = yield* harness(
      [watch(hub, "a")],
      [alone(item("a")), alone({ ...completed("a", "r1"), settled: true })],
    );
    yield* Layer.build(layer);
    yield* TestClock.adjust("15 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:a", "ended:a"]]);
  }).pipe(Effect.scoped),
);

it.effect("ends a watch on an archived thread that is not settled", () =>
  Effect.gen(function* () {
    const { layer, attempts } = yield* harness(
      [watch(hub, "a")],
      [alone(item("a")), alone(item("a", { archived: true }))],
    );
    yield* Layer.build(layer);
    yield* TestClock.adjust("15 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["ended:a"]]);
  }).pipe(Effect.scoped),
);

it.effect("a peer that never answers does not hold up local wake-ups, and keeps its state", () =>
  Effect.gen(function* () {
    const { layer, attempts } = yield* harness(
      [watch(hub, "a"), watch(studio, "b")],
      [
        {
          threads: [
            [hub, [item("a")]],
            [studio, [item("b")]],
          ],
        },
        {
          threads: [
            [hub, [completed("a", "r1")]],
            [studio, [item("b")]],
          ],
          hung: [studio],
        },
        {
          threads: [
            [hub, [completed("a", "r1")]],
            [studio, [completed("b", "r1")]],
          ],
        },
      ],
    );
    yield* Layer.build(layer);
    // The second pass waits out the peer's read limit, then reports what the hub showed.
    yield* TestClock.adjust("15 seconds");
    yield* TestClock.adjust("10 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:a"]]);
    // The peer comes back; b's baseline survived the timeout, so its completion is reported.
    yield* TestClock.adjust("15 seconds");
    expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:b"]]);
  }).pipe(Effect.scoped),
);

it.effect(
  "with watchAll, wakes for unwatched threads but never for subagents or Home threads",
  () =>
    Effect.gen(function* () {
      const subagent = {
        relationshipToParent: "subagent",
        parentThreadId: ThreadId.make("a"),
      } as const;
      const { layer, attempts } = yield* harness(
        [],
        [
          alone(item("sub", subagent), item("home:old"), item("a")),
          alone(
            item("sub", { ...subagent, status: "failed" }),
            completed("home:old", "r1"),
            completed("a", "r1"),
          ),
        ],
        true,
      );
      yield* Layer.build(layer);
      yield* TestClock.adjust("15 seconds");
      expect((yield* Queue.clear(attempts)).map(summary)).toEqual([["completed:a"]]);
    }).pipe(Effect.scoped),
);
