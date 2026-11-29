import { expect, it } from "@effect/vitest";
import {
  type EnvironmentId,
  EnvironmentId as makeEnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type FleetInvokeInput,
  type HomeSettings,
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

const item = (
  threadId: string,
  overrides: Partial<OrchestratorMcpThreadListItem> = {},
): OrchestratorMcpThreadListItem => ({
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
  ...overrides,
});

const completed = (threadId: string, run: string) =>
  item(threadId, { status: "completed", latestRunId: RunId.make(run) });

const watch = (
  environmentId: EnvironmentId,
  threadId: string,
  reason: HomeWatch["reason"] = "requested",
): HomeWatch => ({ environmentId, threadId: ThreadId.make(threadId), reason });

const settings = (watches: ReadonlyArray<HomeWatch>, watchAll = false): HomeSettings => ({
  threadId: home,
  watchAll,
  watches,
});

type Reads = ReadonlyMap<EnvironmentId, HomeWatcher.EnvironmentRead>;

const full = (...threads: ReadonlyArray<OrchestratorMcpThreadListItem>) => ({
  threads,
  complete: true,
});
const reads = (entries: ReadonlyArray<readonly [EnvironmentId, HomeWatcher.EnvironmentRead]>) =>
  new Map(entries);

/** Passes over one Home, each starting from the state the last one left. */
const watcher = (known: ReadonlyArray<HomeWatch>) => {
  let previous: ReadonlyMap<string, HomeWatcher.WatchedThreadState> = new Map();
  const knownWatchKeys = new Set(
    known.map((w) => HomeWatcher.watchKey(w.environmentId, w.threadId)),
  );
  return (input: {
    readonly home: HomeSettings;
    readonly reads: Reads;
    readonly pending?: ReadonlyMap<string, "question" | "approval">;
  }) => {
    const result = HomeWatcher.diffWatchedThreads({
      previous,
      knownWatchKeys,
      pending: new Map(),
      labelFor: () => undefined,
      ...input,
    });
    previous = result.next;
    return result.events.map(({ kind, threadId }) => `${kind}:${threadId}`);
  };
};

const hubOnly = (...threads: ReadonlyArray<OrchestratorMcpThreadListItem>) =>
  reads([[hub, full(...threads)]]);

const key = (threadId: string) => HomeWatcher.watchKey(hub, threadId);

it("baselines a first sighting and reports each completed run once", () => {
  const watches = [watch(hub, "a")];
  const pass = watcher(watches);
  const run = (thread: OrchestratorMcpThreadListItem) =>
    pass({ home: settings(watches), reads: hubOnly(thread) });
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
  const run = (thread: OrchestratorMcpThreadListItem) =>
    pass({ home: settings(watches), reads: hubOnly(thread) });
  expect(run(item("a"))).toEqual([]);
  expect(run(item("a", { status: "failed" }))).toEqual(["failed:a"]);
  expect(run(item("a", { status: "failed" }))).toEqual([]);
  expect(run(item("a", { status: "failed", latestRunId: RunId.make("r2") }))).toEqual(["failed:a"]);
});

it("wakes for a waiting thread only when it has a pending request", () => {
  const watches = [watch(hub, "a"), watch(hub, "b")];
  const pass = watcher(watches);
  const run = (
    a: OrchestratorMcpThreadListItem,
    b: OrchestratorMcpThreadListItem,
    pending: ReadonlyArray<readonly [string, "question" | "approval"]> = [],
  ) =>
    pass({
      home: settings(watches),
      reads: hubOnly(a, b),
      pending: new Map(pending.map(([id, kind]) => [key(id), kind])),
    });
  expect(run(item("a"), item("b"))).toEqual([]);
  // b waits on background work; a asks a question.
  expect(
    run(item("a", { status: "waiting" }), item("b", { status: "waiting" }), [["a", "question"]]),
  ).toEqual(["question:a"]);
  expect(
    run(item("a", { status: "waiting" }), item("b", { status: "waiting" }), [["a", "question"]]),
  ).toEqual([]);
  // The same run then needs an approval: a new kind fires again.
  expect(
    run(item("a", { status: "waiting" }), item("b", { status: "waiting" }), [["a", "approval"]]),
  ).toEqual(["approval:a"]);
  // b's background work finishes, then it asks for something.
  expect(
    run(item("a", { status: "waiting" }), item("b", { status: "waiting" }), [
      ["a", "approval"],
      ["b", "question"],
    ]),
  ).toEqual(["question:b"]);
});

it("ends a watch when a fully read environment no longer lists the thread", () => {
  const watches = [watch(hub, "a"), watch(hub, "b")];
  const pass = watcher(watches);
  expect(pass({ home: settings(watches), reads: hubOnly(item("a"), item("b")) })).toEqual([]);
  expect(pass({ home: settings(watches), reads: hubOnly(item("a")) })).toEqual(["ended:b"]);
  // Home dropped the watch once it heard, so nothing more is said about b.
  expect(pass({ home: settings([watches[0]!]), reads: hubOnly(item("a")) })).toEqual([]);
});

it("keeps state for an environment it could not read in full", () => {
  const watches = [watch(studio, "a")];
  const pass = watcher(watches);
  const run = (read: Reads) => pass({ home: settings(watches), reads: read });
  expect(run(reads([[studio, full(item("a"))]]))).toEqual([]);
  // Unread, and read only in part: neither proves the thread gone.
  expect(run(reads([]))).toEqual([]);
  expect(run(reads([[studio, { threads: [], complete: false }]]))).toEqual([]);
  // The baseline survived, so this is a completion rather than a first sighting.
  expect(run(reads([[studio, full(completed("a", "r1"))]]))).toEqual(["completed:a"]);
});

it("compares a launch watch added after start-up with an empty state", () => {
  const launched = watch(hub, "new", "launched");
  const requested = watch(hub, "later", "requested");
  const pass = watcher([]);
  const run = (
    watches: ReadonlyArray<HomeWatch>,
    ...threads: ReadonlyArray<OrchestratorMcpThreadListItem>
  ) => pass({ home: settings(watches), reads: hubOnly(...threads) });
  // The thread has not arrived yet, which is not an end.
  expect(run([launched, requested])).toEqual([]);
  // Home's launch finished before the first look; a requested watch only baselines.
  expect(run([launched, requested], completed("new", "r1"), completed("later", "r1"))).toEqual([
    "completed:new",
  ]);
  expect(run([launched, requested], completed("new", "r1"), completed("later", "r1"))).toEqual([]);
});

it("never wakes Home for Home threads or subagents", () => {
  const pass = watcher([]);
  const run = (...threads: ReadonlyArray<OrchestratorMcpThreadListItem>) =>
    pass({ home: settings([], true), reads: hubOnly(...threads) });
  const quiet = [
    item("home:old"),
    item("sub", { relationshipToParent: "subagent", parentThreadId: ThreadId.make("a") }),
    item("a"),
  ];
  expect(run(...quiet)).toEqual([]);
  expect(
    run(
      completed("home:old", "r1"),
      item("sub", { status: "failed", relationshipToParent: "subagent" }),
      completed("a", "r1"),
    ),
  ).toEqual(["completed:a"]);
});

it("with watchAll, baselines every thread and drops state when watchAll ends", () => {
  const pass = watcher([]);
  expect(pass({ home: settings([], true), reads: hubOnly(item("a")) })).toEqual([]);
  expect(pass({ home: settings([], true), reads: hubOnly(completed("a", "r1")) })).toEqual([
    "completed:a",
  ]);
  // Without watchAll or a watch, a is forgotten: seeing it again is a first sighting.
  expect(pass({ home: settings([]), reads: hubOnly(completed("a", "r2")) })).toEqual([]);
  expect(pass({ home: settings([], true), reads: hubOnly(completed("a", "r2")) })).toEqual([]);
});

// The layer, with every collaborator replaced by a small fake of the fleet.
const harness = Effect.fn(function* (watches: ReadonlyArray<HomeWatch>) {
  const settingsContext = yield* Layer.build(
    ServerSettings.layerTest({ home: { threadId: home, watchAll: false, watches } }),
  );
  const serverSettings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
  const attempts = yield* Queue.unbounded<ReadonlyArray<HomeWatchEvent>>();
  const fleet = {
    lists: new Map<EnvironmentId, ReadonlyArray<OrchestratorMcpThreadListItem>>(),
    requests: new Map<string, { requestIds: Array<string>; approvalRequestIds: Array<string> }>(),
    reportFailures: 0,
  };
  const run = (environmentId: EnvironmentId, { request }: FleetInvokeInput) => {
    if (request.op === "threads.list") {
      const threads = fleet.lists.get(environmentId);
      return threads === undefined
        ? Effect.fail(
            new OrchestratorMcpFailure({ code: "environment_unavailable", message: "offline" }),
          )
        : Effect.succeed({
            projectId: null,
            currentThreadId: null,
            threads,
            nextCursor: null,
            total: threads.length,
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
                    home: {
                      threadId: home,
                      watchAll: false,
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
          reach: Effect.succeed({
            hostConnected: false,
            environments: [{ environmentId: studio, label: "Studio", connected: true }],
          }),
          invoke: (environmentId, input) => run(environmentId, input),
        }),
      ),
    ),
  );
  return { layer, fleet, attempts };
});

it.effect("polls every environment and reports what changed since the last pass", () =>
  Effect.gen(function* () {
    const watches = [watch(hub, "a"), watch(studio, "b"), watch(hub, "gone")];
    const { layer, fleet, attempts } = yield* harness(watches);
    fleet.lists.set(hub, [item("a")]);
    fleet.lists.set(studio, [item("b")]);
    // Pass one baselines a and b, and ends the watch on a thread that left while the server was down.
    yield* Layer.build(layer);
    expect(yield* Queue.take(attempts)).toEqual([
      { environmentId: hub, environmentLabel: "Hub", threadId: "gone", title: "", kind: "ended" },
    ]);

    fleet.lists.set(hub, [completed("a", "r1")]);
    fleet.lists.set(studio, [item("b", { status: "waiting" })]);
    fleet.requests.set(`${studio}:b`, { requestIds: [], approvalRequestIds: ["req-1"] });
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
    const { layer, fleet, attempts } = yield* harness([watch(hub, "gone")]);
    fleet.lists.set(hub, []);
    fleet.reportFailures = 1;
    yield* Layer.build(layer);
    const first = yield* Queue.take(attempts);
    yield* TestClock.adjust("15 seconds");
    expect(yield* Queue.take(attempts)).toEqual(first);
  }).pipe(Effect.scoped),
);
