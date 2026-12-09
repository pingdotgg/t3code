import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { NO_LIST_FILTER, type NeedsYouFilterState } from "./needsYouFilterStore";
import type { SidebarView, SidebarViewsState } from "./sidebarViews";
import { EMPTY_LENS, needsYouLens, viewLens, type ThreadListLens } from "./threadListLens";
import {
  countRailNeedsYou,
  createViewFromFilter,
  filterSidebarThreadList,
  singleScopeProjectId,
  unplacedNeedsYouFor,
  savedIssueViewShortcuts,
  savedViewLens,
  shouldApplySavedView,
  toggleIssueViewPin,
  unpinSidebarView,
} from "./sidebarThreadFilter.logic";

const NOW = "2026-03-09T12:00:00.000Z";
const NO_FILTER = { filter: null, viewId: null } as const;
type RailFilter = "all" | "blocked" | "waiting" | "done";

/** The store state the rail or a view sets: a view's lens, or the rail filter's. */
function lensState(
  active: { filter: RailFilter | null; viewId: string | null },
  views: ReadonlyArray<SidebarView> = [],
): NeedsYouFilterState {
  if (active.filter === null) return NO_LIST_FILTER;
  const view = views.find((candidate) => candidate.id === active.viewId);
  return { ...(view ? viewLens(view) : needsYouLens(active.filter)), viewId: active.viewId };
}

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    ...overrides,
  });
}

function subagentOf(parent: SidebarThreadSummary, id: string, overrides: ThreadFixtureOverrides) {
  return thread(id, {
    environmentId: parent.environmentId,
    lineage: {
      rootThreadId: parent.lineage.rootThreadId,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    },
    ...overrides,
  });
}

const failedRuntime = {
  status: "failed",
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: "Provider turn failed.",
  updatedAt: "2026-03-09T10:05:00.000Z",
} as NonNullable<SidebarThreadSummary["runtime"]>;

const keyOf = (value: SidebarThreadSummary) => `${value.environmentId}:${value.id}`;

const LIST = {
  scopedProjectKeys: null,
  delegatedUnderParent: new Set<string>(),
  subagentTreeEnabled: true,
  routeKey: null,
} as const;

function filterList(
  threads: ReadonlyArray<SidebarThreadSummary>,
  active: { filter: RailFilter | null; viewId: string | null } | NeedsYouFilterState,
  views: ReadonlyArray<SidebarView> = [],
  list: Partial<{
    scopedProjectKeys: ReadonlySet<string> | null;
    delegatedUnderParent: ReadonlySet<string>;
    subagentTreeEnabled: boolean;
    routeKey: string | null;
  }> = {},
) {
  return filterSidebarThreadList({
    ...LIST,
    ...list,
    threads,
    active: "filter" in active ? lensState(active, views) : active,
    views,
    localLastVisitedAtByKey: {},
    now: NOW,
  });
}

describe("filterSidebarThreadList", () => {
  it("shows every thread when no filter is active", () => {
    const threads = [thread("a"), thread("b", { hasPendingApprovals: true })];
    const result = filterList(threads, NO_FILTER);
    expect(result.shownKeys).toBeNull();
    expect(result.active).toBe(false);
    expect(result.isEmpty).toBe(false);
    expect([...result.revealKeys]).toEqual([]);
  });

  it("shows only matching threads", () => {
    const blocked = thread("blocked", { runtime: failedRuntime });
    const idle = thread("idle");
    const waiting = thread("waiting", { hasPendingApprovals: true });
    const blockedLater = thread("blocked-later", { runtime: failedRuntime });
    const result = filterList([blocked, idle, waiting, blockedLater], {
      filter: "blocked",
      viewId: null,
    });
    expect(result.shownKeys).toEqual(new Set([keyOf(blocked), keyOf(blockedLater)]));
    expect(result.count).toBe(2);
    expect(result.isEmpty).toBe(false);
  });

  it("keeps the parent of a matching subagent and reveals it, keyed by environment", () => {
    const parent = thread("parent");
    const child = subagentOf(parent, "child", { hasPendingUserInput: true });
    const other = thread("other");
    const result = filterList([parent, child, other], { filter: "waiting", viewId: null });
    // The subagent has no row of its own: it shows under its parent's.
    expect(result.shownKeys).toEqual(new Set([keyOf(parent)]));
    expect([...result.revealKeys]).toEqual([keyOf(parent)]);
  });

  it("does not reveal a same-id parent from another environment", () => {
    const parent = thread("parent", { environmentId: EnvironmentId.make("env-a") });
    const twin = thread("parent", { environmentId: EnvironmentId.make("env-b") });
    const child = subagentOf(parent, "child", { hasPendingUserInput: true });
    const result = filterList([parent, twin, child], { filter: "waiting", viewId: null });
    expect([...result.revealKeys]).toEqual([keyOf(parent)]);
    expect(result.shownKeys).toEqual(new Set([keyOf(parent)]));
  });

  it("reports an empty result rather than an empty list without explanation", () => {
    const result = filterList([thread("idle")], { filter: "done", viewId: null });
    expect(result.shownKeys).toEqual(new Set());
    expect(result.active).toBe(true);
    expect(result.isEmpty).toBe(true);
    expect(result.count).toBe(0);
  });

  it("counts a waiting chain once, as the rail counter does", () => {
    const parent = thread("parent", { hasPendingApprovals: true });
    const child = subagentOf(parent, "child", { hasPendingApprovals: true });
    expect(filterList([parent, child], { filter: "waiting", viewId: null }).count).toBe(1);
  });

  it("limits a view's filter to its project and names the view", () => {
    const here = thread("here", { runtime: failedRuntime });
    const elsewhere = thread("elsewhere", {
      runtime: failedRuntime,
      projectId: ProjectId.make("project-2"),
    });
    const view: SidebarView = {
      id: "v1",
      name: "Blocked here",
      kind: "threads",
      filter: "blocked",
      projectId: "project-1",
    };
    const result = filterList([here, elsewhere], { filter: "blocked", viewId: "v1" }, [view]);
    expect(result.shownKeys).toEqual(new Set([keyOf(here)]));
    expect(result.view).toEqual(view);
  });

  it("still applies the filter when its view was deleted", () => {
    const blocked = thread("blocked", { runtime: failedRuntime });
    const result = filterList([blocked, thread("idle")], { filter: "blocked", viewId: "gone" });
    expect(result.shownKeys).toEqual(new Set([keyOf(blocked)]));
    expect(result.view).toBeNull();
  });

  it("reads the sidebar's local visit watermark, as the rows do, when the server has none", () => {
    const base = makeThreadFixture({ id: ThreadId.make("done"), projectId: ProjectId.make("p") });
    const shell = presentThreadShell(base.environmentId, {
      ...base.source,
      latestRunId: RunId.make("run-done"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-09T10:05:00.000Z"),
    });
    const { lastVisitedAt: _omitted, ...completed } = shell;
    const done = lensState({ filter: "done", viewId: null });
    const withoutVisit = filterSidebarThreadList({
      ...LIST,
      threads: [completed],
      active: done,
      views: [],
      localLastVisitedAtByKey: {},
      now: NOW,
    });
    const visitedBefore = filterSidebarThreadList({
      ...LIST,
      threads: [completed],
      active: done,
      views: [],
      localLastVisitedAtByKey: { [keyOf(completed)]: "2026-03-09T10:01:00.000Z" },
      now: NOW,
    });
    expect(withoutVisit.shownKeys).toEqual(new Set());
    expect(visitedBefore.shownKeys).toEqual(new Set([keyOf(completed)]));
  });

  const waiting = { filter: "waiting", viewId: null } as const;
  const scope = (...projects: string[]) =>
    new Set(projects.map((project) => `environment-test:${project}`));

  it("counts only matches inside the project scope and says how many are outside", () => {
    const outside = thread("outside", {
      hasPendingApprovals: true,
      projectId: ProjectId.make("project-2"),
    });
    const result = filterList([thread("idle"), outside], waiting, [], {
      scopedProjectKeys: scope("project-1"),
    });
    expect(result.shownKeys).toEqual(new Set());
    expect(result.count).toBe(0);
    expect(result.isEmpty).toBe(true);
    expect(result.outsideScopeCount).toBe(1);
  });

  // Changed on purpose: a settled or snoozed parent folds its family away, so its matching
  // subagents are reported with the shelved threads instead of counted where no row shows them.
  it("reports the matching subagents of a settled or snoozed parent as shelved", () => {
    const settled = thread("settled", { settledOverride: "settled" });
    const snoozed = {
      ...thread("snoozed"),
      snoozedUntil: "2026-03-10T00:00:00.000Z",
    } as SidebarThreadSummary;
    const settledChild = subagentOf(settled, "settled-child", { hasPendingUserInput: true });
    const snoozedChild = subagentOf(snoozed, "snoozed-child", { hasPendingUserInput: true });
    const result = filterList([settled, snoozed, settledChild, snoozedChild], waiting);
    expect(result.shownKeys).toEqual(new Set());
    expect(result.revealKeys).toEqual(new Set());
    expect(result.count).toBe(0);
    expect(result.shelvedCount).toBe(2);
    expect(result.isEmpty).toBe(true);
  });

  // Changed on purpose (final review I2): with the tree off, a match's nearest listed ancestor
  // stands for it, so the rail's count always has a row to show.
  it("shows the parent row for a matching subagent when the subagent tree is off", () => {
    const parent = thread("parent");
    const child = subagentOf(parent, "child", { hasPendingUserInput: true });
    const result = filterList([parent, child], waiting, [], { subagentTreeEnabled: false });
    expect(result.shownKeys).toEqual(new Set([keyOf(parent)]));
    expect(result.revealKeys).toEqual(new Set());
    expect(result.isEmpty).toBe(false);
    expect(result.count).toBe(1);
  });

  it("shows the parent row for a matching delegated task when the subagent tree is off", () => {
    const parent = thread("parent");
    const task: SidebarThreadSummary = {
      ...thread("task", { hasPendingApprovals: true }),
      delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
    };
    const result = filterList([parent, task], waiting, [], {
      delegatedUnderParent: new Set([`${task.environmentId}\u0000${task.id}`]),
      subagentTreeEnabled: false,
    });
    expect(result.shownKeys).toEqual(new Set([keyOf(parent)]));
    expect(result.revealKeys).toEqual(new Set());
    expect(result.count).toBe(1);
  });

  it("neither lists nor counts a waiting subagent whose parent is archived, as it has no row", () => {
    const parent = thread("parent", { archivedAt: "2026-03-09T09:00:00.000Z" });
    const child = subagentOf(parent, "child", { hasPendingUserInput: true });
    const result = filterList([parent, child], waiting);
    expect(result.shownKeys).toEqual(new Set());
    expect(result.count).toBe(0);
    expect(result.outsideScopeCount).toBe(0);
    // It still needs the user, so the list notes it (as the rail does).
    expect(result.unplacedCount).toBe(1);
  });

  it("neither lists nor counts a waiting subagent whose parent is not loaded", () => {
    const parent = thread("parent");
    const child = subagentOf(parent, "child", { hasPendingUserInput: true });
    const result = filterList([child], waiting);
    expect(result.shownKeys).toEqual(new Set());
    expect(result.count).toBe(0);
  });

  it("lists a waiting delegated task on its own row when its parent is archived", () => {
    const parent = thread("parent", { archivedAt: "2026-03-09T09:00:00.000Z" });
    const task: SidebarThreadSummary = {
      ...thread("task", { hasPendingApprovals: true }),
      delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
    };
    // The shell store leaves a task with an archived parent out of delegatedUnderParent.
    const result = filterList([parent, task], waiting);
    expect(result.shownKeys).toEqual(new Set([keyOf(task)]));
    expect(result.count).toBe(1);
  });

  it("reveals the parent of a matching task delegated under it", () => {
    const parent = thread("parent");
    const task: SidebarThreadSummary = {
      ...thread("task", { hasPendingApprovals: true }),
      delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
    };
    // The shell store keys delegated tasks as environment NUL thread id.
    const result = filterList([parent, task], waiting, [], {
      delegatedUnderParent: new Set([`${task.environmentId}\u0000${task.id}`]),
    });
    expect(result.shownKeys).toEqual(new Set([keyOf(parent)]));
    expect(result.revealKeys).toEqual(new Set([keyOf(parent)]));
  });

  it("keeps the open thread's row when it stops matching", () => {
    const opened = thread("opened");
    const result = filterList([opened], { filter: "done", viewId: null }, [], {
      routeKey: keyOf(opened),
    });
    expect(result.shownKeys).toEqual(new Set([keyOf(opened)]));
    expect(result.isEmpty).toBe(true);
    // The empty state says why a row is still there.
    expect(result.routeShownUnmatched).toBe(true);
  });

  it("does not call the open thread unmatched when it matches", () => {
    const opened = thread("opened", { hasPendingApprovals: true });
    const result = filterList([opened], waiting, [], { routeKey: keyOf(opened) });
    expect(result.count).toBe(1);
    expect(result.routeShownUnmatched).toBe(false);
  });
});

describe("filterSidebarThreadList with a status, project and order lens", () => {
  const runningRuntime = { ...failedRuntime, status: "running", lastError: null } as NonNullable<
    SidebarThreadSummary["runtime"]
  >;
  const lens = (change: Partial<ThreadListLens>): NeedsYouFilterState => ({
    ...EMPTY_LENS,
    ...change,
    viewId: null,
  });

  it("shows every status in the set", () => {
    const working = thread("working", { runtime: runningRuntime });
    const blocked = thread("blocked", { runtime: failedRuntime });
    const idle = thread("idle");
    const result = filterList([working, blocked, idle], lens({ statuses: ["working", "blocked"] }));
    expect(result.shownKeys).toEqual(new Set([keyOf(working), keyOf(blocked)]));
    expect(result.count).toBe(2);
    expect(result.filter).toBeNull();
    expect(result.statuses).toEqual(["working", "blocked"]);
  });

  it("limits statuses to every project in the set", () => {
    const inOne = thread("one", { runtime: failedRuntime });
    const inTwo = thread("two", { runtime: failedRuntime, projectId: ProjectId.make("project-2") });
    const inThree = thread("three", {
      runtime: failedRuntime,
      projectId: ProjectId.make("project-3"),
    });
    const result = filterList(
      [inOne, inTwo, inThree],
      lens({ statuses: ["blocked"], projectIds: ["project-1", "project-3"] }),
    );
    expect(result.shownKeys).toEqual(new Set([keyOf(inOne), keyOf(inThree)]));
    expect(result.count).toBe(2);
  });

  it("with only projects, keeps every listed row of them, settled and snoozed included", () => {
    const active = thread("active");
    const settled = thread("settled", { settledOverride: "settled" });
    const parent = thread("parent");
    const child = subagentOf(parent, "child", {});
    const other = thread("other", { projectId: ProjectId.make("project-2") });
    const archived = thread("archived", { archivedAt: "2026-03-09T09:00:00.000Z" });
    const result = filterList(
      [active, settled, parent, child, other, archived],
      lens({ projectIds: ["project-1"] }),
    );
    expect(result.shownKeys).toEqual(new Set([keyOf(active), keyOf(settled), keyOf(parent)]));
    expect(result.count).toBe(3);
    expect(result.unplacedCount).toBe(0);
  });

  it("matches working and idle on listed rows only: no subagents, no reveal, count is rows", () => {
    const idleParent = thread("idle-parent");
    const idleChildren = [1, 2, 3].map((n) => subagentOf(idleParent, `idle-child-${n}`, {}));
    const runningParent = thread("running-parent", { runtime: runningRuntime });
    const idleUnderRunning = subagentOf(runningParent, "idle-under-running", {});
    const runningUnderIdle = subagentOf(idleParent, "running-child", { runtime: runningRuntime });
    const all = [idleParent, ...idleChildren, runningParent, idleUnderRunning, runningUnderIdle];

    const idle = filterList(all, lens({ statuses: ["idle"] }));
    expect(idle.shownKeys).toEqual(new Set([keyOf(idleParent)]));
    expect(idle.count).toBe(1);
    expect(idle.revealKeys).toEqual(new Set());

    const working = filterList(all, lens({ statuses: ["working"] }), [], {
      subagentTreeEnabled: false,
    });
    expect(working.shownKeys).toEqual(new Set([keyOf(runningParent)]));
    expect(working.count).toBe(1);
  });

  it("includes settled and snoozed rows for working and idle, as a project set does", () => {
    const settled = thread("settled", { settledOverride: "settled" });
    const idle = thread("idle");
    const other = thread("other", { projectId: ProjectId.make("project-2") });
    const result = filterList(
      [settled, idle, other],
      lens({ statuses: ["idle"], projectIds: ["project-1"] }),
    );
    expect(result.shownKeys).toEqual(new Set([keyOf(settled), keyOf(idle)]));
    expect(result.count).toBe(2);
    expect(result.shelvedCount).toBe(0);
  });

  it("leaves settled rows out of rail statuses, as the rail does, but counts them apart", () => {
    const settledBlocked = thread("settled-blocked", {
      runtime: failedRuntime,
      settledOverride: "settled",
    });
    const result = filterList([settledBlocked, thread("idle")], lens({ statuses: ["blocked"] }));
    expect(result.shownKeys).toEqual(new Set());
    expect(result.isEmpty).toBe(true);
    expect(result.shelvedCount).toBe(1);
  });

  it("combines rail and row statuses without counting a thread twice", () => {
    const blocked = thread("blocked", { runtime: failedRuntime });
    const working = thread("working", { runtime: runningRuntime });
    const result = filterList(
      [blocked, working, thread("idle")],
      lens({
        statuses: ["blocked", "working"],
      }),
    );
    expect(result.shownKeys).toEqual(new Set([keyOf(blocked), keyOf(working)]));
    expect(result.count).toBe(2);
  });

  it("does not filter for an order alone, but reports it", () => {
    const result = filterList([thread("a")], lens({ order: "created" }));
    expect(result.shownKeys).toBeNull();
    expect(result.active).toBe(false);
    expect(result.isEmpty).toBe(false);
    expect(result.order).toBe("created");
  });

  it("notes a matching thread with no row only for blocked and needs-input", () => {
    const archived = thread("archived", { archivedAt: "2026-03-09T09:00:00.000Z" });
    const orphan = subagentOf(archived, "orphan", { runtime: runningRuntime });
    expect(filterList([archived, orphan], lens({ statuses: ["working"] })).unplacedCount).toBe(0);
    const waitingOrphan = subagentOf(archived, "w", { hasPendingUserInput: true });
    expect(
      filterList([archived, waitingOrphan], lens({ statuses: ["needs-input", "working"] }))
        .unplacedCount,
    ).toBe(1);
  });
});

describe("countRailNeedsYou", () => {
  const archivedAt = "2026-03-09T09:00:00.000Z";
  const parent = thread("parent");
  const archived = thread("archived", { archivedAt });
  const task: SidebarThreadSummary = {
    ...thread("task", { hasPendingApprovals: true }),
    delegatedFrom: { environmentId: parent.environmentId, threadId: parent.id, title: "Parent" },
  };
  const delegatedUnderParent = new Set([`${task.environmentId}\u0000${task.id}`]);
  const threads = [
    parent,
    archived,
    task,
    subagentOf(parent, "child", { hasPendingUserInput: true }),
    subagentOf(archived, "orphan", { hasPendingUserInput: true }),
    subagentOf(thread("missing"), "unloaded", { runtime: failedRuntime }),
    thread("blocked", { runtime: failedRuntime }),
    thread("outside", { runtime: failedRuntime, projectId: ProjectId.make("project-2") }),
  ];

  it("counts what the unscoped filtered list counts, whatever the subagent tree setting", () => {
    const { counts, unplaced } = countRailNeedsYou({
      threads,
      localLastVisitedAtByKey: {},
      now: NOW,
      delegatedUnderParent,
    });
    expect(counts).toEqual({ all: 4, blocked: 2, waiting: 2, done: 0 });
    // The orphan (archived parent) waits and the unloaded subagent is blocked: no row, but noted.
    expect(unplaced).toEqual({ blocked: 1, waiting: 1 });
    for (const filter of ["all", "blocked", "waiting", "done"] as const) {
      for (const subagentTreeEnabled of [true, false]) {
        const listed = filterList(threads, { filter, viewId: null }, [], {
          delegatedUnderParent,
          subagentTreeEnabled,
        });
        expect(listed.count).toBe(counts[filter]);
        expect(listed.unplacedCount).toBe(unplacedNeedsYouFor(unplaced, filter));
      }
    }
  });

  it("matches the list for a lens of several rail statuses, so sums agree too", () => {
    const { counts } = countRailNeedsYou({
      threads,
      localLastVisitedAtByKey: {},
      now: NOW,
      delegatedUnderParent,
    });
    const listed = filterList(
      threads,
      { ...EMPTY_LENS, statuses: ["blocked", "needs-input"], viewId: null },
      [],
      { delegatedUnderParent },
    );
    expect(listed.count).toBe(counts.blocked + counts.waiting);
    // A rail filter applied with an order still counts the same.
    const ordered = filterList(
      threads,
      { ...needsYouLens("all"), order: "activity", viewId: null },
      [],
      { delegatedUnderParent },
    );
    expect(ordered.count).toBe(counts.all);
    expect(ordered.filter).toBe("all");
  });

  it("notes unplaced waiting and blocked threads per filter, the same on rail and list", () => {
    const rail = countRailNeedsYou({
      threads,
      localLastVisitedAtByKey: {},
      now: NOW,
      delegatedUnderParent,
    });
    const list = (filter: "all" | "blocked" | "waiting" | "done") =>
      filterList(threads, { filter, viewId: null }, [], { delegatedUnderParent }).unplacedCount;
    expect(list("waiting")).toBe(1);
    expect(list("blocked")).toBe(1);
    expect(list("all")).toBe(2);
    expect(unplacedNeedsYouFor(rail.unplaced, "all")).toBe(list("all"));
  });

  it("counts an unplaced waiting chain once, at its top", () => {
    // The grandchild's request rolls up to the child, whose parent is archived: neither has a row.
    const child = subagentOf(archived, "chain-child", { hasPendingUserInput: true });
    const grandchild = subagentOf(child, "chain-grandchild", { hasPendingUserInput: true });
    const rail = countRailNeedsYou({
      threads: [archived, child, grandchild],
      localLastVisitedAtByKey: {},
      now: NOW,
      delegatedUnderParent: new Set(),
    });
    expect(rail.counts.all).toBe(0);
    expect(rail.unplaced).toEqual({ blocked: 0, waiting: 1 });
    const listed = filterList([archived, child, grandchild], { filter: "waiting", viewId: null });
    expect(listed.unplacedCount).toBe(1);
    expect(listed.isEmpty).toBe(true);
  });

  it("leaves an unplaced done thread out of the note", () => {
    const base = makeThreadFixture({ id: ThreadId.make("done"), projectId: ProjectId.make("p") });
    const shell = presentThreadShell(base.environmentId, {
      ...base.source,
      latestRunId: RunId.make("run-done"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-09T10:05:00.000Z"),
    });
    const { lastVisitedAt: _omitted, ...placedDone } = shell;
    const orphanDone: SidebarThreadSummary = {
      ...placedDone,
      id: ThreadId.make("orphan-done"),
      lineage: {
        ...placedDone.lineage,
        parentThreadId: archived.id,
        relationshipToParent: "subagent",
      },
    };
    const visited = {
      [keyOf(placedDone)]: "2026-03-09T10:01:00.000Z",
      [keyOf(orphanDone)]: "2026-03-09T10:01:00.000Z",
    };
    const doneThreads = [archived, placedDone, orphanDone];
    const rail = countRailNeedsYou({
      threads: doneThreads,
      localLastVisitedAtByKey: visited,
      now: NOW,
      delegatedUnderParent: new Set(),
    });
    // The placed one proves the fixture is done; the orphan one is neither counted nor noted.
    expect(rail.counts.done).toBe(1);
    expect(rail.unplaced).toEqual({ blocked: 0, waiting: 0 });
    const listed = filterSidebarThreadList({
      ...LIST,
      threads: doneThreads,
      active: lensState({ filter: "done", viewId: null }),
      views: [],
      localLastVisitedAtByKey: visited,
      now: NOW,
    });
    expect(listed.count).toBe(1);
    expect(listed.unplacedCount).toBe(0);
  });
});

const blockedView: SidebarView = { id: "v1", name: "Blocked", kind: "threads", filter: "blocked" };

// regression: the rail and the filter counted 48 matches while the list showed none. Each sat
// under a settled or snoozed thread, so its row was a shelf row or a collapsed settled subagent.
describe("matches under a settled or snoozed thread", () => {
  const completedRun = {
    id: RunId.make("run-1"),
    status: "completed",
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt: "2026-03-09T10:00:01.000Z",
    completedAt: "2026-03-09T10:05:00.000Z",
  } as unknown as NonNullable<SidebarThreadSummary["latestRun"]>;
  const done = { latestRun: completedRun, lastVisitedAt: "2026-03-09T10:00:00.000Z" };
  const settled = { settledOverride: "settled", settledAt: "2026-03-09T11:00:00.000Z" } as const;
  const listedParent = thread("listed-parent");
  const settledChild = subagentOf(listedParent, "settled-child", settled);
  const doneUnderSettledChild = subagentOf(settledChild, "done-grandchild", done);
  const settledParent = thread("settled-parent", settled);
  const doneUnderSettledParent = subagentOf(settledParent, "done-child", done);
  const snoozedParent = thread("snoozed-parent", {
    snoozedAt: "2026-03-09T11:00:00.000Z",
    snoozedUntil: "2026-03-10T11:00:00.000Z",
  });
  const blockedUnderSnoozed = subagentOf(snoozedParent, "blocked-child", {
    runtime: failedRuntime,
  });
  const shownDone = thread("shown-done", done);
  const threads = [
    listedParent,
    settledChild,
    doneUnderSettledChild,
    settledParent,
    doneUnderSettledParent,
    snoozedParent,
    blockedUnderSnoozed,
    shownDone,
  ];

  it("counts only what the list shows, in the rail and the list alike", () => {
    const { counts } = countRailNeedsYou({
      threads,
      localLastVisitedAtByKey: {},
      now: NOW,
      delegatedUnderParent: new Set(),
    });
    expect(counts).toEqual({ all: 1, blocked: 0, waiting: 0, done: 1 });
    for (const filter of ["all", "blocked", "waiting", "done"] as const) {
      const listed = filterList(threads, { filter, viewId: null });
      expect(listed.count).toBe(counts[filter]);
    }
    const all = filterList(threads, { filter: "all", viewId: null });
    expect(all.shownKeys).toEqual(new Set([keyOf(shownDone)]));
    expect([...all.revealKeys]).toEqual([]);
    // The hidden ones are reported with the shelved threads instead.
    expect(all.shelvedCount).toBe(3);
  });
});

describe("createViewFromFilter", () => {
  it("adds a threads view for the active lens and pins it, with fields older builds read", () => {
    const state = createViewFromFilter(
      { views: [], pinnedIds: [] },
      { id: "new", name: "  Needs me  ", lens: needsYouLens("waiting") },
    );
    expect(state).toEqual({
      views: [
        {
          id: "new",
          name: "Needs me",
          kind: "threads",
          filter: "waiting",
          statuses: ["needs-input"],
          projectIds: [],
          order: "manual",
        },
      ],
      pinnedIds: ["new"],
    });
  });

  it("saves several statuses, projects and an order; older builds see all and no project", () => {
    const lens: ThreadListLens = {
      statuses: ["idle", "working"],
      projectIds: ["project-1", "project-2"],
      order: "created",
    };
    const [view] = createViewFromFilter(
      { views: [], pinnedIds: [] },
      { id: "new", name: "Mine", lens },
    ).views;
    expect(view).toEqual({
      id: "new",
      name: "Mine",
      kind: "threads",
      filter: "all",
      statuses: ["working", "idle"],
      projectIds: ["project-1", "project-2"],
      order: "created",
    });
    expect(viewLens(view!)).toEqual({ ...lens, statuses: ["working", "idle"] });
  });

  it("saves the project the sidebar is scoped to, and the view applies it", () => {
    const state = createViewFromFilter(
      { views: [], pinnedIds: [] },
      {
        id: "new",
        name: "Blocked in Vantage",
        lens: savedViewLens(needsYouLens("blocked"), "project-2"),
      },
    );
    expect(state.views).toEqual([
      {
        id: "new",
        name: "Blocked in Vantage",
        kind: "threads",
        filter: "blocked",
        projectId: "project-2",
        statuses: ["blocked"],
        projectIds: ["project-2"],
        order: "manual",
      },
    ]);
    const here = thread("here", { runtime: failedRuntime });
    const vantage = thread("vantage", {
      runtime: failedRuntime,
      projectId: ProjectId.make("project-2"),
    });
    const result = filterList([here, vantage], { filter: "blocked", viewId: "new" }, state.views);
    expect(result.shownKeys).toEqual(new Set([keyOf(vantage)]));
    expect(result.count).toBe(1);
  });
});

describe("savedViewLens", () => {
  it("keeps the lens's own projects over the sidebar's scope", () => {
    const lens = { ...needsYouLens("done"), projectIds: ["project-1"] };
    expect(savedViewLens(lens, "project-2").projectIds).toEqual(["project-1"]);
    expect(savedViewLens(needsYouLens("done")).projectIds).toEqual([]);
  });

  it("keeps a lens with no statuses as it is, so an order alone does not become a project filter", () => {
    const orderOnly = { ...EMPTY_LENS, order: "created" as const };
    expect(savedViewLens(orderOnly, "project-2")).toEqual(orderOnly);
    expect(savedViewLens(needsYouLens("done"), "project-2").projectIds).toEqual(["project-2"]);
  });
});

describe("shouldApplySavedView", () => {
  const waiting = needsYouLens("waiting");
  it("applies the saved view only while its bare lens is still the active one", () => {
    expect(shouldApplySavedView({ ...waiting, viewId: null }, waiting)).toBe(true);
    // Cleared, changed, or taken over by another view while the save was pending.
    expect(shouldApplySavedView(NO_LIST_FILTER, waiting)).toBe(false);
    expect(shouldApplySavedView({ ...needsYouLens("blocked"), viewId: null }, waiting)).toBe(false);
    // The sort is a saved setting, not part of a bare lens, so changing it keeps the save.
    expect(shouldApplySavedView({ ...waiting, order: "created", viewId: null }, waiting)).toBe(
      true,
    );
    expect(shouldApplySavedView({ ...waiting, viewId: "other" }, waiting)).toBe(false);
  });
});

describe("singleScopeProjectId", () => {
  const ref = (environmentId: string, projectId: string) => ({ environmentId, projectId });

  it("names the project when the scope is one project, in one or more environments", () => {
    expect(singleScopeProjectId([[ref("env-a", "p1")]])).toBe("p1");
    expect(singleScopeProjectId([[ref("env-a", "p1"), ref("env-b", "p1")]])).toBe("p1");
  });

  it("names no project for no scope, several projects, or a group spanning project ids", () => {
    expect(singleScopeProjectId([])).toBeUndefined();
    expect(singleScopeProjectId([[ref("env-a", "p1")], [ref("env-a", "p2")]])).toBeUndefined();
    expect(singleScopeProjectId([[ref("env-a", "p1"), ref("env-b", "p2")]])).toBeUndefined();
  });
});

describe("unpinSidebarView", () => {
  it("keeps an unpinned threads view so it can be pinned again", () => {
    const state = unpinSidebarView({ views: [blockedView], pinnedIds: ["v1"] }, blockedView);
    expect(state).toEqual({ views: [blockedView], pinnedIds: [] });
  });

  it("removes a Work items view, which exists only as a pin", () => {
    const ado: SidebarView = { id: "a1", name: "Mine", kind: "ado", filter: "all", adoViewId: "x" };
    expect(unpinSidebarView({ views: [ado], pinnedIds: ["a1"] }, ado)).toEqual({
      views: [],
      pinnedIds: [],
    });
  });
});

describe("Work items saved views", () => {
  const mine = { id: "x", name: "Assigned to me" };
  const sprint = { id: "y", name: "Sprint 9" };
  const pinnedMine: SidebarView = {
    id: "a1",
    name: "Assigned to me",
    kind: "ado",
    filter: "all",
    adoViewId: "x",
  };

  it("lists every saved view with the pin that points at it", () => {
    const state: SidebarViewsState = { views: [pinnedMine], pinnedIds: ["a1"] };
    expect(savedIssueViewShortcuts([mine, sprint], state)).toEqual([
      { savedView: mine, pin: pinnedMine },
      { savedView: sprint, pin: null },
    ]);
  });

  it("pins a saved view as a Work items view and unpins it again", () => {
    const pinned = toggleIssueViewPin({ views: [], pinnedIds: [] }, sprint, "a2");
    expect(pinned).toEqual({
      views: [{ id: "a2", name: "Sprint 9", kind: "ado", filter: "all", adoViewId: "y" }],
      pinnedIds: ["a2"],
    });
    expect(toggleIssueViewPin(pinned, sprint, "unused")).toEqual({ views: [], pinnedIds: [] });
  });
});
