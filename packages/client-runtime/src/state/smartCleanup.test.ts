import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  type SmartCleanupReason,
  smartCleanupRevision,
  type SmartCleanupRow,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import {
  buildSmartCleanupView,
  createSmartCleanupViewAtoms,
  currentSmartCleanupReport,
  finishSmartCleanupCheck,
  mergeSmartCleanupRows,
  heldThreadKeys,
  type SmartCleanupCheckStates,
  smartCleanupLiveDelta,
  type SmartCleanupEnvironmentInput,
  smartCleanupPullRequestHref,
  startSmartCleanupCheck,
  visibleSmartCleanupRows,
  withholdForThreadsUnder,
} from "./smartCleanup.ts";

const assessedAt = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const assessedMs = DateTime.toEpochMillis(assessedAt);
const desk = EnvironmentId.make("desk");
const laptop = EnvironmentId.make("laptop");

/** Only the facts the digest, the active check and the remote-work check read. */
const thread = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    status: "completed",
    latestRunId: null,
    latestUserMessageAt: assessedAt,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    settledOverride: null,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: assessedAt,
    updatedAt: assessedAt,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("root"),
    },
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const row = (
  id: string,
  reason: SmartCleanupReason,
  parentThreadId: string | null = null,
): SmartCleanupRow => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project"),
  title: id,
  parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
  revision: smartCleanupRevision(thread()),
  reason,
  reasonAt: null,
  protections: [],
  requestAt: assessedAt,
  resultAt: null,
  pullRequests: [],
});

/** `heldThreadKeys`, with each thread list given as an array. */
const heldKeys = (
  environments: ReadonlyArray<
    Omit<Parameters<typeof heldThreadKeys>[0][number], "threads"> & {
      readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    }
  >,
) =>
  heldThreadKeys(
    environments.map((environment) => ({
      ...environment,
      threads: new Map(environment.threads.map((entry) => [entry.id, entry] as const)),
    })),
  );

const scanned = (
  environmentId: EnvironmentId,
  rows: ReadonlyArray<SmartCleanupRow>,
  liveThreads: ReadonlyArray<readonly [string, OrchestrationV2ThreadShell]> | null = null,
): SmartCleanupEnvironmentInput => {
  const merged = mergeSmartCleanupRows({ generatedAt: assessedAt, rows }, []);
  return {
    environmentId,
    status: "scanned",
    rows: merged,
    ...smartCleanupLiveDelta(
      merged,
      liveThreads && new Map(liveThreads.map(([id, live]) => [ThreadId.make(id), live])),
      assessedMs,
    ),
  };
};

describe("buildSmartCleanupView", () => {
  it("counts every row once across environments that reuse thread ids", () => {
    const view = buildSmartCleanupView([
      scanned(desk, [
        row("a", "running"),
        row("child", "question", "a"),
        row("orphan", "follows_parent", "settled-parent"),
      ]),
      scanned(laptop, [row("a", "pull_request_merged")]),
      {
        environmentId: EnvironmentId.make("away"),
        status: "offline",
        rows: new Map(),
        changed: [],
        arrivals: 0,
      },
    ]);

    expect(view.total).toBe(4);
    expect(view.counts).toEqual({ ready: 1, needs_you: 1, gap: 0, changed: 0, waiting: 2 });
    // A child that needs the user is listed by its own outcome, not under its waiting parent.
    const child = view.entries.find((entry) => entry.threadId === "child");
    expect(child).toMatchObject({ bucket: "needs_you", parentTitle: "a" });
    expect(view.entries.find((entry) => entry.threadId === "orphan")?.parentTitle).toBeNull();
    // An offline environment is unknown, never an empty one.
    expect(view.complete).toBe(false);
    expect(view.scanning).toBe(false);
  });

  it("withdraws a Ready row once its live thread's facts change", () => {
    const watched = thread({
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 7,
          url: "https://github.com/acme/app/pull/7",
          source: "created",
          linkedAt: "2026-09-04T12:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    const view = buildSmartCleanupView([
      scanned(
        desk,
        [
          row("linked-since", "pull_request_merged"),
          row("steady", "pull_request_merged"),
          // Archiving or deleting a listed thread takes it out of the live list.
          row("archived-since", "pull_request_merged"),
          row("idle-child", "follows_parent", "steady"),
        ],
        [
          // A pull request sync changes a link without moving the thread's updatedAt.
          ["linked-since", watched],
          ["steady", thread()],
          ["new", thread()],
          ["settled-since", thread({ settledOverride: "settled", settledAt: assessedAt })],
        ],
      ),
    ]);

    expect(view.counts).toMatchObject({ ready: 1, changed: 2, waiting: 1 });
    expect(view.entries.find((entry) => entry.threadId === "linked-since")?.bucket).toBe("changed");
    expect(view.entries.find((entry) => entry.threadId === "archived-since")?.bucket).toBe(
      "changed",
    );
    expect(view.outdated).toBe(3);
  });

  it("withdraws the last listed row when the loaded live list becomes empty", () => {
    expect(
      buildSmartCleanupView([scanned(desk, [row("a", "pull_request_merged")], [])]).counts,
    ).toMatchObject({ ready: 0, changed: 1 });
  });

  it("reports a rescan while the last report's rows stay listed", () => {
    const view = buildSmartCleanupView([
      { ...scanned(desk, [row("a", "pull_request_merged")]), refreshing: true },
    ]);

    expect(view).toMatchObject({ scanning: true, total: 1 });
  });

  it("sees a thread that arrives after an empty report", () => {
    expect(buildSmartCleanupView([scanned(desk, [], [["new", thread()]])]).outdated).toBe(1);
  });
});

describe("visibleSmartCleanupRows", () => {
  it("lists only loaded, shown threads and the nested threads under them", () => {
    const rows = new Map(
      [
        row("hidden", "pull_request_merged"),
        // Idle subagents are not in the live list, so they follow the thread above them.
        row("hidden-child", "follows_parent", "hidden"),
        row("hidden-grandchild", "question", "hidden-child"),
        row("shown", "pull_request_merged"),
        row("shown-child", "follows_parent", "shown"),
        // Archived on another device: no longer loaded, so it can be a hidden thread.
        row("gone", "pull_request_merged"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const standingOf = (threadId: ThreadId) =>
      threadId === "hidden" ? "hidden" : threadId === "shown" ? "shown" : "absent";
    const visible = visibleSmartCleanupRows(rows, standingOf);

    expect([...visible.keys()]).toEqual(["shown", "shown-child"]);
    // A hidden thread that is still active is not news either.
    expect(
      smartCleanupLiveDelta(
        visible,
        new Map([
          [ThreadId.make("hidden"), thread()],
          [ThreadId.make("shown"), thread()],
        ]),
        assessedMs,
        (threadId) => threadId === "hidden",
      ),
    ).toEqual({ changed: [], arrivals: 0 });
  });
});

describe("withholdForThreadsUnder", () => {
  it("makes a Ready row wait until a task it gave to another machine is known to be done", () => {
    const delegatedFrom = (id: string) => ({
      delegatedFrom: { environmentId: desk, threadId: ThreadId.make(id), title: id },
    });
    // The task's own thread, on the laptop, with the parent it reports to on the desk.
    const task = (parent: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
      thread({ id: ThreadId.make(`task:${parent}`), ...delegatedFrom(parent), ...overrides });
    const tasks = [
      // Only the laptop's report knows that a message is held in this one.
      task("ready"),
      // Assessed as idle, then it got new work: its row no longer describes it.
      task("asks", { status: "running", latestRunId: RunId.make("run") }),
      // It arrived after the report, so nothing is known about it.
      task("unassessed"),
      task("idle"),
      // A settled task is done.
      task("settled", { settledOverride: "settled", settledAt: assessedAt }),
    ];
    const taskRows = new Map(
      [
        row("task:ready", "queue_held"),
        row("task:asks", "follows_parent"),
        row("task:idle", "follows_parent"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const parentKeys = (ids: ReadonlyArray<string>) =>
      new Set(ids.map((id) => threadKey({ environmentId: desk, threadId: ThreadId.make(id) })));
    const rows = taskRows;
    const working = heldKeys([{ environmentId: laptop, threads: tasks, rows, current: true }]);
    expect(working).toEqual(parentKeys(["ready", "asks", "unassessed"]));
    // With no current report (it loads, it failed, or Smart cleanup is off there), nothing is
    // known: not a task, and not what is under a settled task, which the list can leave out.
    expect(heldKeys([{ environmentId: laptop, threads: tasks, rows, current: false }])).toEqual(
      parentKeys(["ready", "asks", "unassessed", "idle", "settled"]),
    );

    const parents = new Map(
      [
        {
          ...row("ready", "pull_request_merged"),
          reasonPullRequestUrl: "https://example.com/pull/1",
        },
        row("asks", "question"),
        row("idle", "pull_request_merged"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const next = withholdForThreadsUnder(parents, (threadId) =>
      working.has(threadKey({ environmentId: desk, threadId })),
    );

    expect([...next.values()].map((entry) => entry.reason)).toEqual([
      "delegated_work",
      // A row that needs the user keeps its own reason.
      "question",
      "pull_request_merged",
    ]);
    // The merged pull request is not what the row waits for now.
    expect(next.get(ThreadId.make("ready"))).not.toHaveProperty("reasonPullRequestUrl");
  });
});

describe("heldThreadKeys", () => {
  it("passes a hold up a chain of tasks on three machines", () => {
    const phone = EnvironmentId.make("phone");
    const first = ThreadId.make("first");
    const second = ThreadId.make("second");
    const third = ThreadId.make("third");
    const keys = heldKeys([
      { environmentId: desk, threads: [thread({ id: first })], rows: null, current: true },
      {
        environmentId: laptop,
        threads: [
          thread({
            id: second,
            delegatedFrom: { environmentId: desk, threadId: first, title: "first" },
          }),
        ],
        // The second thread reads idle: only the third knows about the new work.
        rows: new Map([[second, row("second", "follows_parent")]]),
        current: true,
      },
      {
        environmentId: phone,
        threads: [
          thread({
            id: third,
            status: "running",
            latestRunId: RunId.make("run"),
            delegatedFrom: { environmentId: laptop, threadId: second, title: "second" },
          }),
        ],
        rows: new Map([[third, row("third", "follows_parent")]]),
        current: true,
      },
    ]);

    expect(keys).toEqual(
      new Set([
        threadKey({ environmentId: laptop, threadId: second }),
        threadKey({ environmentId: desk, threadId: first }),
      ]),
    );
  });
});

describe("heldThreadKeys with a local subagent in the chain", () => {
  it("passes the hold through a nested thread to the thread above it", () => {
    const top = ThreadId.make("top");
    const subagent = ThreadId.make("subagent");
    const remote = ThreadId.make("remote");
    const nested = {
      parentThreadId: top,
      relationshipToParent: "subagent" as const,
      rootThreadId: top,
    };
    const held = (deskThreads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      heldKeys([
        {
          environmentId: desk,
          threads: deskThreads,
          rows: new Map([[subagent, row("subagent", "follows_parent", "top")]]),
          current: true,
        },
        {
          environmentId: laptop,
          threads: [
            thread({
              id: remote,
              status: "running",
              latestRunId: RunId.make("run"),
              delegatedFrom: { environmentId: desk, threadId: subagent, title: "subagent" },
            }),
          ],
          rows: new Map([[remote, row("remote", "follows_parent")]]),
          current: true,
        },
      ]);
    const both = new Set([
      threadKey({ environmentId: desk, threadId: subagent }),
      threadKey({ environmentId: desk, threadId: top }),
    ]);

    expect(held([thread({ id: top }), thread({ id: subagent, lineage: nested })])).toEqual(both);
    // A settled subagent still passes the hold up: its task got new work after it settled.
    const settled = { settledOverride: "settled" as const, settledAt: assessedAt };
    expect(
      held([thread({ id: top }), thread({ id: subagent, lineage: nested, ...settled })]),
    ).toEqual(both);
    // The thread list leaves an idle subagent out. Its row still names its parent.
    expect(held([thread({ id: top })])).toEqual(both);
  });
});

describe("heldThreadKeys with a nested thread that needs the user", () => {
  it("holds the thread above a side chat that asks for approval, also a snoozed one", () => {
    const rows = new Map(
      [
        row("parent", "pull_request_merged"),
        // An idle side chat is not in the thread list. Its row says what it needs.
        row("side-chat", "approval", "parent"),
        row("napping", "snoozed"),
        row("asks", "question", "napping"),
        row("alone", "pull_request_merged"),
        row("idle-child", "follows_parent", "alone"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const held = heldKeys([{ environmentId: desk, threads: [], rows, current: true }]);
    const next = withholdForThreadsUnder(rows, (threadId) =>
      held.has(threadKey({ environmentId: desk, threadId })),
    );

    expect(Object.fromEntries([...next].map(([id, entry]) => [id, entry.reason]))).toEqual({
      parent: "delegated_work",
      "side-chat": "approval",
      // The sidebar wakes a snoozed thread when a thread under it needs the user.
      napping: "delegated_work",
      asks: "question",
      alone: "pull_request_merged",
      "idle-child": "follows_parent",
    });
  });
});

describe("heldThreadKeys with a row from before its thread was settled", () => {
  it("does not hold the thread above a nested thread the server has settled", () => {
    const rows = new Map(
      [row("parent", "pull_request_merged"), row("nested", "failed", "parent")].map(
        (entry) => [entry.threadId, entry] as const,
      ),
    );
    const nested = (overrides: Partial<OrchestrationV2ThreadShell>) =>
      thread({
        id: ThreadId.make("nested"),
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent"),
        },
        ...overrides,
      });
    const held = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      heldKeys([{ environmentId: desk, threads, rows, current: true }]).size;

    // The list leaves an idle nested thread out, so its row is what is known.
    expect(held([])).toBe(1);
    // An idle row for such a thread vouches for its parent only from a current report: after
    // a rescan starts, or after the list reloads, a subagent that failed since is left out too.
    const idle = new Map(
      [row("parent", "pull_request_merged"), row("nested", "follows_parent", "parent")].map(
        (entry) => [entry.threadId, entry] as const,
      ),
    );
    const heldBy = (current: boolean) =>
      heldKeys([{ environmentId: desk, threads: [], rows: idle, current }]).size;
    expect(heldBy(true)).toBe(0);
    expect(heldBy(false)).toBe(1);
    expect(held([nested({ status: "failed" })])).toBe(1);
    expect(held([nested({ settledOverride: "settled", settledAt: assessedAt })])).toBe(0);
  });
});

describe("currentSmartCleanupReport", () => {
  it("does not take the report a failed rescan left behind", () => {
    const report = { generatedAt: assessedAt, rows: [row("a", "follows_parent")] };
    const failed = AsyncResult.failure<typeof report, Error>(Cause.fail(new Error("offline")), {
      previousSuccess: Option.some(AsyncResult.success(report)),
    });

    // The result still holds the old report, which is why the rows are not read from it.
    expect(AsyncResult.getOrElse(failed, () => null)).toBe(report);
    expect(currentSmartCleanupReport(failed)).toBeNull();
    expect(currentSmartCleanupReport(AsyncResult.success(report, { waiting: true }))).toBeNull();
    expect(currentSmartCleanupReport(AsyncResult.success(report))).toBe(report);
  });
});

describe("smartCleanupLiveDelta", () => {
  it("withdraws a row when its snooze ends, with no change to the thread", () => {
    const wakeAt = DateTime.add(assessedAt, { hours: 1 });
    const rows = new Map(
      [
        // A snoozed question that does not block: the run is at work until the snooze ends,
        // and then the question needs the user.
        { ...row("running", "running"), snoozeEndsAt: wakeAt },
        // An idle subagent is not in the thread list.
        { ...row("nested", "snoozed", "running"), snoozeEndsAt: wakeAt },
        row("steady", "running"),
      ].map((entry) => [entry.threadId, entry] as const),
    );
    const live = new Map([
      [ThreadId.make("running"), thread()],
      [ThreadId.make("steady"), thread()],
    ]);
    const changedAt = (at: DateTime.Utc) =>
      smartCleanupLiveDelta(rows, live, DateTime.toEpochMillis(at)).changed;

    expect(changedAt(assessedAt)).toEqual([]);
    expect(changedAt(wakeAt)).toEqual(["running", "nested"]);
  });
});

describe("check states", () => {
  it("counts checks under way and lets only the newest one decide the failure note", () => {
    let states: SmartCleanupCheckStates = new Map();
    states = startSmartCleanupCheck(states, "row", 1);
    states = startSmartCleanupCheck(states, "row", 2);
    // The older check ends last, and it failed. The newer one succeeded.
    states = finishSmartCleanupCheck(states, "row", 2, false);
    states = finishSmartCleanupCheck(states, "row", 1, true);
    expect(states.get("row")).toEqual({ pending: [], failed: false, turn: 2 });
  });

  it("does not let a check from before a scan end a check started after it", () => {
    // Check 1 started, then "Scan again" dropped the states, then check 2 started.
    const afterScan = startSmartCleanupCheck(new Map(), "row", 2);
    const lateAnswer = finishSmartCleanupCheck(afterScan, "row", 1, true);
    expect(lateAnswer.get("row")).toEqual({ pending: [2], failed: false, turn: 2 });
    expect(finishSmartCleanupCheck(lateAnswer, "row", 2, false).get("row")?.pending).toEqual([]);
    // With no newer check, the late answer changes nothing either.
    expect(finishSmartCleanupCheck(new Map(), "row", 1, true).size).toBe(0);
  });
});

describe("smartCleanupPullRequestHref", () => {
  it("opens only web addresses", () => {
    expect(smartCleanupPullRequestHref("https://github.com/acme/app/pull/7")).toBe(
      "https://github.com/acme/app/pull/7",
    );
    expect(smartCleanupPullRequestHref("HTTP://forge.local/pr/7")).toBe("HTTP://forge.local/pr/7");
    expect(smartCleanupPullRequestHref("some-app://open?path=x")).toBeNull();
    expect(smartCleanupPullRequestHref("javascript:alert(1)")).toBeNull();
  });
});

describe("mergeSmartCleanupRows", () => {
  it("replaces an inspected row and drops one that is gone", () => {
    const rows = mergeSmartCleanupRows(
      { generatedAt: assessedAt, rows: [row("a", "pull_request_open"), row("b", "running")] },
      [
        [ThreadId.make("a"), { row: row("a", "pull_request_merged"), request: null, reply: null }],
        [ThreadId.make("b"), { row: null, request: null, reply: null }],
      ],
    );

    expect([...rows.values()].map((merged) => merged.reason)).toEqual(["pull_request_merged"]);
  });
});

describe("createSmartCleanupViewAtoms", () => {
  /** One writable atom for each environment, as a client's sources are. */
  const perEnvironment = <A>(initial: A) => {
    const atoms = new Map<EnvironmentId, Atom.Writable<A>>();
    return (environmentId: EnvironmentId) => {
      // Kept alive, as a client's sources are: closing the report must not reset them.
      const atom = atoms.get(environmentId) ?? Atom.make(initial).pipe(Atom.keepAlive);
      atoms.set(environmentId, atom);
      return atom;
    };
  };
  /** The desk scans. The laptop is connected with Smart cleanup off. */
  const mountReport = () => {
    const reportAtom = perEnvironment<AsyncResult.AsyncResult<typeof emptyReport, Error>>(
      AsyncResult.initial(true),
    );
    const liveThreadsAtom = perEnvironment<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(
      new Map(),
    );
    const threadListStatusAtom = perEnvironment<"live" | "pending" | "failed">("pending");
    const threadListGenerationAtom = perEnvironment(1);
    const atoms = createSmartCleanupViewAtoms({
      environmentIdsAtom: Atom.make([desk, laptop]),
      connectedEnvironmentIdsAtom: Atom.make([desk, laptop]),
      serverConfigsAtom: Atom.make(
        new Map([
          [
            desk,
            {
              settings: { smartCleanupEnabled: true },
              environment: { capabilities: { smartCleanup: true } },
            },
          ],
        ]),
      ),
      reportAtom,
      liveThreadsAtom,
      threadListStatusAtom,
      threadListGenerationAtom,
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      tagFilterActiveAtom: Atom.make(false),
    });
    const registry = AtomRegistry.make();
    // As a screen does: the view is read from the moment the report opens.
    const close = registry.mount(atoms.viewAtom);
    return {
      close,
      registry,
      viewAtom: atoms.viewAtom,
      view: () => registry.get(atoms.viewAtom),
      report: reportAtom(desk),
      threads: liveThreadsAtom(desk),
      listOf: threadListStatusAtom,
      reload: () => registry.set(threadListGenerationAtom(desk), 2),
    };
  };
  const emptyReport = { generatedAt: assessedAt, rows: [] as ReadonlyArray<SmartCleanupRow> };

  it("withdraws a report when its list reloads while another machine's list still loads", () => {
    const { registry, view, report, threads, listOf, reload } = mountReport();
    const parent = ThreadId.make("parent");
    registry.set(listOf(desk), "live");
    registry.set(threads, new Map([[parent, thread({ id: parent })]]));
    registry.set(
      report,
      AsyncResult.success({
        ...emptyReport,
        rows: [row("parent", "pull_request_merged"), row("child", "follows_parent", "parent")],
      }),
    );
    // The laptop's list still loads, so nothing is listed yet.
    expect(view().total).toBe(0);
    // The subagent fails, and the reloaded list leaves it out as it left the idle one out.
    reload();
    registry.set(listOf(laptop), "live");
    expect(view().counts).toMatchObject({ ready: 0, changed: 2 });

    // "Scan again": the report on screen stays out of date until its replacement arrives.
    const shown = registry.get(report);
    registry.set(
      report,
      AsyncResult.success(shown._tag === "Success" ? shown.value : emptyReport, { waiting: true }),
    );
    expect(view().counts).toMatchObject({ ready: 0, changed: 2 });
    registry.set(
      report,
      AsyncResult.success({
        ...emptyReport,
        // The new scan sees the failed subagent, which holds the thread above it.
        rows: [row("parent", "pull_request_merged"), row("child", "failed", "parent")],
      }),
    );
    expect(view().counts).toMatchObject({ ready: 0, changed: 0, waiting: 1, needs_you: 1 });
    registry.dispose();
  });

  it("still counts a thread that arrived when the list reloads on an empty report", () => {
    const { registry, view, report, threads, listOf, reload } = mountReport();
    registry.set(listOf(desk), "live");
    registry.set(listOf(laptop), "live");
    registry.set(report, AsyncResult.success(emptyReport));
    const arrived = ThreadId.make("arrived");
    registry.set(threads, new Map([[arrived, thread({ id: arrived })]]));
    expect(view().outdated).toBe(1);

    reload();
    expect(view().outdated).toBe(1);
    registry.dispose();
  });

  it("starts without marks when the report is closed during a scan and opened again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { close, registry, viewAtom, view, report, threads, listOf, reload } = mountReport();
    const ready = ThreadId.make("ready");
    registry.set(listOf(desk), "live");
    registry.set(listOf(laptop), "live");
    registry.set(threads, new Map([[ready, thread({ id: ready })]]));
    // The scan is under way when the report closes. Its mark must not outlive it.
    expect(view().scanning).toBe(true);
    close();
    // The registry drops an atom that nothing reads on a later task.
    await vi.advanceTimersByTimeAsync(1);
    reload();

    registry.mount(viewAtom);
    registry.set(
      report,
      AsyncResult.success({ ...emptyReport, rows: [row("ready", "pull_request_merged")] }),
    );
    expect(view().counts).toMatchObject({ ready: 1, changed: 0 });
    registry.dispose();
    vi.useRealTimers();
  });
});
