import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isThreadWorking as isSidebarThreadWorking,
  sortInboxThreadsByReturn,
} from "@t3tools/client-runtime/state/thread-inbox";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
  shouldRecedeThreadListRow,
} from "@t3tools/client-runtime/state/thread-status";
import {
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  deleteSelectedThreadEntries,
  getFallbackThreadIdAfterDelete,
  pinOrderKeyBetween,
  resolveSidebarSweepKeys,
  resolveThreadStatusPill,
  resolveSidebarDropTarget,
  sidebarMarkerId,
  planSidebarGroupMove,
  planSidebarThreadDrop,
  applySidebarThreadDrop,
  resolveSidebarReorderableThreadKeys,
  sortPinnedThreadsForSidebar,
  shouldNavigateAfterThreadPark,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  resolveSidebarDropVerb,
  groupSidebarThreadsByProject,
  threadGroupDestinations,
  withoutRemovedCheckout,
} from "./Sidebar.logic";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  adjacentGroupMembers,
  placePinnedGroups,
} from "@t3tools/client-runtime/state/thread-groups";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "../types";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import { resolveSidebarRouteReveal } from "./sidebar/routeReveal";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("withoutRemovedCheckout", () => {
  const worktree = { branch: "t3/task", worktreePath: "/worktrees/task" };
  const removed = { branch: null, worktreePath: null };

  it.each([
    { why: "a live checkout", thread: worktree, isRepo: true, project: null, to: worktree },
    { why: "a removed worktree", thread: worktree, isRepo: false, project: null, to: removed },
  ])("$why", ({ thread, isRepo, project, to }) => {
    expect(withoutRemovedCheckout(thread, { isRepo }, project)).toEqual(to);
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it.each([
    ["connecting", "connecting", "Connecting"],
    ["reconnecting", "reconnecting", "Reconnecting"],
    ["offline", "offline", "Offline"],
    ["connected", "working", "Working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, status, label) => {
      const thread = { ...baseThread, connectionPhase };
      expect(resolveThreadListStatus(thread)).toBe(status);
      expect(resolveThreadStatusPill({ thread })).toMatchObject({
        label,
        pulse: status === "working",
      });
      expect(thread.runtime.status).toBe("running");
    },
  );

  it("keeps cached requests and terminal outcomes when the connection is lost", () => {
    const thread = { ...baseThread, connectionPhase: "reconnecting" as const };
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingApprovals: true } })?.label,
    ).toBe("Pending Approval");
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingUserInput: true } })?.label,
    ).toBe("Awaiting Input");
    for (const status of ["failed", "completed", "cancelled", "interrupted", "idle"] as const) {
      const online = {
        ...baseThread,
        runtime: { ...baseThread.runtime, status, activeRunId: null },
      };
      const disconnected = { ...online, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListStatus(disconnected)).toBe(resolveThreadListStatus(online));
      expect(resolveThreadStatusPill({ thread: disconnected })).toEqual(
        resolveThreadStatusPill({ thread: online }),
      );
    }
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows failed, not completed, when the unseen run failed", () => {
    const failed = {
      ...baseThread,
      interactionMode: "default" as const,
      latestRun: { ...makeLatestRun(), status: "failed" as const },
      lastVisitedAt: "2026-03-09T10:04:00.000Z",
      runtime: {
        ...baseThread.runtime,
        status: "failed" as const,
        activeRunId: null,
        lastError: "Provider turn failed.",
      },
    };
    expect(resolveThreadStatusPill({ thread: failed })).toMatchObject({
      label: "Failed",
      pulse: false,
    });
    // The failure sends the thread to the inbox, so its pill must not say it is still waiting.
    const watching = {
      ...failed,
      pendingBackgroundTasks: [
        {
          taskId: "pr-watch",
          description: "Watching pull request #7",
          kind: "monitor" as const,
          awaited: true as const,
        },
      ],
    };
    expect(isSidebarThreadWorking(watching)).toBe(false);
    expect(resolveThreadStatusPill({ thread: watching })).toMatchObject({ label: "Failed" });
    // A run blocked on another thread is still waiting, as its sidebar row says.
    const blocked = {
      ...watching,
      runtime: { ...failed.runtime, status: "running" as const },
      blockedOnThreadWait: true,
    };
    expect(resolveThreadListStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({ label: "Waiting" });
  });
});

function makeThread(overrides: ThreadFixtureOverrides = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set(),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });

  it.each([
    ["settled", { settledOverride: "settled", settledAt: "2026-03-09T10:06:00.000Z" }],
    [
      "subagent",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "subagent",
        },
      },
    ],
  ] as const)("skips a %s thread the sidebar does not list", (_state, parked) => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-visible"),
          createdAt: "2026-03-09T10:01:00.000Z",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-parked"),
          createdAt: "2026-03-09T10:02:00.000Z",
          updatedAt: "2026-03-09T10:06:00.000Z",
          ...parked,
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          createdAt: "2026-03-09T10:03:00.000Z",
          updatedAt: "2026-03-09T10:03:00.000Z",
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set([
        threadKey({
          environmentId: localEnvironmentId,
          threadId: ThreadId.make("thread-delegated"),
        }),
      ]),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-visible"));
  });
});

describe("pinOrderKeyBetween", () => {
  it("stays strictly ordered under repeated top insertion", () => {
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });
});

describe("sortPinnedThreadsForSidebar", () => {
  const pinnable = (input: { id: string; createdAt: string; pinOrderKey?: string | null }) => ({
    id: input.id,
    createdAt: input.createdAt,
    pinOrderKey: input.pinOrderKey ?? null,
  });

  it("sorts keyed threads by key ahead of keyless threads in creation order", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "keyless-old", createdAt: "2026-03-09T08:00:00.000Z" }),
      pinnable({ id: "second", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" }),
      pinnable({ id: "keyless-new", createdAt: "2026-03-09T12:00:00.000Z" }),
      pinnable({ id: "first", createdAt: "2026-03-09T07:00:00.000Z", pinOrderKey: "g" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "first",
      "second",
      "keyless-new",
      "keyless-old",
    ]);
  });
});

describe("resolveSidebarSweepKeys", () => {
  const ordered = ["a", "b", "c", "d", "blocked"];
  const canSettle = (key: string) => key !== "blocked";

  it("leaves out rows that cannot settle and rows that left the list", () => {
    expect(resolveSidebarSweepKeys(ordered, "c", "blocked", canSettle)).toEqual(["c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "gone", "a", canSettle)).toEqual([]);
  });
});

describe("navigation after parking a thread", () => {
  it.each([
    ["settle", "settled", null, "thread", true],
    ["settle", "settled", null, "other-thread", false],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", true],
  ] as const)(
    "%s with state %s / %s on %s navigates: %s",
    (
      action,
      settledOverride,
      snoozedUntil,
      currentThreadKey,
      expected,
      hasPendingApprovals: boolean = false,
    ) => {
      expect(
        shouldNavigateAfterThreadPark({
          threadKey: "thread",
          currentThreadKey,
          action,
          now: "2026-09-12T10:00:00.000Z",
          thread: {
            settledOverride,
            snoozedUntil,
            snoozedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals,
            hasPendingUserInput: false,
          },
        }),
      ).toBe(expected);
    },
  );
});

describe("unseen completion with background work", () => {
  it.each([
    {
      roster: "dev server",
      task: { kind: "command" },
      status: "ready",
      receded: false,
      pill: "Completed",
    },
    {
      roster: "awaited command",
      task: { kind: "command", awaited: true },
      status: "waiting",
      receded: true,
      pill: "Waiting",
    },
  ] as const)("presents a completed thread with a $roster roster", (expected) => {
    const thread = presentThreadShell(localEnvironmentId, {
      ...makeThreadFixture().source,
      latestRunId: RunId.make("run-background-completion"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T00:59:00.000Z"),
      pendingBackgroundTasks: [{ taskId: "background-work", ...expected.task }],
    });
    const status = resolveThreadListStatus(thread);
    const isUnread = hasUnseenCompletion(thread);

    expect(isUnread).toBe(true);
    expect(status).toBe(expected.status);
    expect(
      shouldRecedeThreadListRow({
        status,
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(expected.receded);
    expect(isSidebarThreadWorking(thread)).toBe(expected.receded);
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: expected.pill });
  });
});

describe("Working shelf (beta)", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const backgroundTask = {
    taskId: "bg-1",
    description: "Watch build",
    kind: "monitor" as const,
    awaited: true as const,
  };
  const idle = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: makeLatestRun(),
    runtime: null,
  };
  const waiting = {
    ...idle,
    runtime: { ...runtime, status: "idle" as const },
    pendingBackgroundTasks: [backgroundTask],
  };

  it("folds away running threads and threads waiting on background work only", () => {
    expect(isSidebarThreadWorking({ ...idle, runtime })).toBe(true);
    expect(isSidebarThreadWorking(waiting)).toBe(true);
    expect(isSidebarThreadWorking(idle)).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingApprovals: true })).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingUserInput: true })).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...waiting,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe(false);
  });

  describe("sortInboxThreadsByReturn", () => {
    const thread = (
      id: string,
      input: { createdAt: string; completedAt?: string | null; unsettledAt?: string },
    ) => ({
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      createdAt: input.createdAt,
      unsettledAt: input.unsettledAt ?? null,
      latestRun:
        input.completedAt === undefined
          ? null
          : { ...makeLatestRun({ completedAt: input.completedAt }), requestedAt: input.createdAt },
    });

    it("puts the thread that finished last on top, whatever its age", () => {
      const sorted = sortInboxThreadsByReturn([
        thread("new", { createdAt: "2026-03-09T11:00:00.000Z" }),
        thread("old-finished-now", {
          createdAt: "2026-03-01T09:00:00.000Z",
          completedAt: "2026-03-09T12:00:00.000Z",
        }),
        thread("reopened", {
          createdAt: "2026-03-02T09:00:00.000Z",
          unsettledAt: "2026-03-09T11:30:00.000Z",
        }),
      ]);
      expect(sorted.map((entry) => entry.id)).toEqual(["old-finished-now", "reopened", "new"]);
    });
  });

  describe("dragging", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      row("a2", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
      expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
      expect(resolveSidebarDropTarget(items, "p1", "a2")).toMatchObject({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropVerb("active", "working")).toBeNull();
    });

    describe("thread groups", () => {
      const member = (key: string, group: string, hidden = false): SidebarListItem => ({
        kind: "thread",
        key,
        section: "active",
        group,
        ...(hidden ? { hidden: true } : {}),
      });
      const heading = (group: string, collapsed = false): SidebarListItem => ({
        kind: "group",
        key: `heading:${group}`,
        section: "active",
        group,
        ...(collapsed ? { collapsed: true } : {}),
      });
      // G is open. H is collapsed, so its member draws no row.
      const grouped: readonly SidebarListItem[] = [
        marker("pinned-header"),
        marker("pinned-divider"),
        heading("G"),
        member("g1", "G"),
        member("g2", "G"),
        heading("H", true),
        member("h1", "H", true),
        row("a", "active"),
        row("b", "active"),
        row("c", "active"),
        marker("settled-header"),
        row("s1", "settled"),
      ];
      // Groups sit at their first member, so the row order does not follow the keys.
      const keysById = new Map([
        ["a", "b"],
        ["g1", "d"],
        ["g2", "p"],
        ["b", "h"],
        ["h1", "m"],
        ["c", "t"],
      ]);
      const writable = new Set(keysById.keys());

      it.each([
        { name: "under a heading", drag: "a", over: "g1", group: "G", order: "a g1 g2" },
        { name: "between members", drag: "a", over: "g2", group: "G", order: "g1 a g2" },
        { name: "out of its group", drag: "g2", over: "b", group: null, order: "b g2 c" },
        { name: "last in its own group", drag: "g1", over: "g2", group: "G", order: "g2 g1 h1" },
        { name: "on a collapsed heading", drag: "c", over: "heading:H", group: "H", order: "c h1" },
      ])("a thread dropped $name ends in group $group", ({ drag, over, group, order }) => {
        const target = resolveSidebarDropTarget(grouped, drag, over)!;
        expect(target.group).toBe(group);
        expect(target.activeOrder.join(" ")).toContain(order);
        const plan = planSidebarThreadDrop({
          activeKey: drag,
          activeSection: "active",
          target,
          pinnedOrder: [],
          activeOrder: ["a", "g1", "g2", "b", "h1", "c"],
          pinnedKeysById: new Map(),
          activeKeysById: keysById,
          reorderableKeys: writable,
        });
        // The neighbor rows can hold keys out of order. Only the thread is written, plus the
        // member that takes over as first in the group it led.
        const assignments = plan.kind === "move-active" ? plan.assignments : [];
        expect(assignments.map(({ id }) => id)).toEqual(drag === "g1" ? ["g1", "g2"] : [drag]);
        const keys = new Map([...keysById, ...assignments.map((a) => [a.id, a.orderKey] as const)]);
        const groups = new Map([
          ["g1", "G"],
          ["g2", "G"],
          ["h1", "H"],
        ]);
        if (group === null) groups.delete(drag);
        else groups.set(drag, group);
        const sorted = [...keys.keys()].sort((x, y) => (keys.get(x)! < keys.get(y)! ? -1 : 1));
        const listed = adjacentGroupMembers(
          sorted.map((key) => {
            const id = groups.get(key);
            return { key, group: id === undefined ? null : { id, name: id } };
          }),
          true,
        );
        expect(listed.map(({ key }) => key)).toEqual(target.activeOrder);
      });

      // A group whose members all fold lists its Working heading first; the drop must still
      // resolve bounds to threads that hold order keys.
      it("joins a group whose members all folded, bounding by threads", () => {
        const listed: readonly SidebarListItem[] = [
          marker("pinned-divider"),
          heading("G"),
          {
            kind: "subgroup",
            key: "group:active:G:working",
            section: "active",
            group: "G",
            count: 2,
          },
          member("g1", "G"),
          member("g2", "G"),
          row("a", "active"),
        ];
        const target = resolveSidebarDropTarget(listed, "a", "g2")!;
        expect(target.group).toBe("G");
        // Bounds name threads, never the heading that lists first among them.
        expect(target.bounds?.before).toBe("g1");
        expect(target.bounds?.after).toBe("g2");
        const plan = planSidebarThreadDrop({
          activeKey: "a",
          activeSection: "active",
          target,
          pinnedOrder: [],
          activeOrder: ["g1", "g2", "a"],
          pinnedKeysById: new Map(),
          activeKeysById: new Map([
            ["g1", "h"],
            ["g2", "p"],
            ["a", "q"],
          ]),
          reorderableKeys: new Set(["g1", "g2", "a"]),
        });
        expect(plan.kind).not.toBe("none");
      });

      // The stored leader can sit below the Working heading while an idle member draws first.
      // Bounds and the heir read stored order, not the partition's drawn adjacency.
      it("bounds a drop above a group by its stored leader, and heirs only from the leader", () => {
        const pinnedMember = (
          key: string,
          group: string,
          extra: Partial<Extract<SidebarListItem, { kind: "thread" }>> = {},
        ): SidebarListItem => ({ kind: "thread", key, section: "pinned", group, ...extra });
        const pinnedHeading = (
          group: string,
          extra: Partial<Extract<SidebarListItem, { kind: "group" }>> = {},
        ): SidebarListItem => ({
          kind: "group",
          key: `heading:${group}`,
          section: "pinned",
          group,
          ...extra,
        });
        const subgroup: SidebarListItem = {
          kind: "subgroup",
          key: "group:pinned:G:working",
          section: "pinned",
          group: "G",
          count: 1,
          collapsed: true,
        };
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { ...pinnedHeading("G", { leader: "w", successor: "n" }) },
          // Drawn first, but stored second and keyless: the group sits at `w`, not here.
          pinnedMember("n", "G"),
          subgroup,
          pinnedMember("w", "G"),
          pinnedHeading("H"),
          pinnedMember("m", "H"),
          row("x", "pinned"),
        ];
        const keysById = new Map<string, string | null>([
          ["w", "h"],
          ["n", null],
          ["m", "q"],
          ["x", "t"],
        ]);
        // Dropping above the group bounds by the leader's key, so the drop is not rejected.
        const above = resolveSidebarDropTarget(listed, "x", "n")!;
        expect(above.bounds?.after).toBe("w");
        const abovePlan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target: above,
          pinnedOrder: ["w", "n", "m", "x"],
          activeOrder: [],
          pinnedKeysById: keysById,
          activeKeysById: new Map(),
          reorderableKeys: new Set(keysById.keys()),
        });
        expect(abovePlan.kind).toBe("reorder-pinned");
        // Moving the drawn-first member out leaves the group at the leader: no heir.
        expect(resolveSidebarDropTarget(listed, "n", "m")?.heir).toBeUndefined();
        // Moving the leader out hands its place to its stored successor.
        expect(resolveSidebarDropTarget(listed, "w", "m")?.heir).toBe("n");
      });

      it("bounds an internal reorder between working rows by their neighbor", () => {
        const pinnedMember = (
          key: string,
          group: string,
          extra: Partial<Extract<SidebarListItem, { kind: "thread" }>> = {},
        ): SidebarListItem => ({ kind: "thread", key, section: "pinned", group, ...extra });
        // H sits above G. w1 is G's stored leader (drawn below the heading), w2 drawn after it.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:H", section: "pinned", group: "H" },
          pinnedMember("m", "H"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w1",
            successor: "n",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 2,
          },
          pinnedMember("w1", "G", { working: true }),
          pinnedMember("w2", "G", { working: true }),
        ];
        // Dropping w2 above w1 stays inside the group: the bound is w1, not the leader's row,
        // and the lower bound is H's unit, so G keeps its place.
        const target = resolveSidebarDropTarget(listed, "w2", "w1")!;
        expect(target.bounds).toEqual({ before: "m", after: "w1" });
        const plan = planSidebarThreadDrop({
          activeKey: "w2",
          activeSection: "pinned",
          target,
          pinnedOrder: ["m", "w1", "n", "w2"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["m", "f"],
            ["w1", "h"],
            ["n", "p"],
            ["w2", "t"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["m", "n", "w1", "w2"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const w2Key = plan.assignments.find((assignment) => assignment.id === "w2")?.orderKey;
        // Between H and the old leader: only the member moves, the group keeps its position.
        expect(w2Key !== undefined && w2Key > "f" && w2Key < "h").toBe(true);
        expect(plan.assignments.map((assignment) => assignment.id)).toEqual(["w2"]);
      });

      it("joins below a Working heading with compatible stored bounds", () => {
        // Stored w=h, n=p: the idle member draws first but sorts after the leader.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:H", section: "pinned", group: "H" },
          { kind: "thread", key: "m", section: "pinned", group: "H" },
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w",
            successor: "n",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w", section: "pinned", group: "G" },
          { kind: "thread", key: "x", section: "pinned" },
        ];
        const target = resolveSidebarDropTarget(listed, "x", "w")!;
        expect(target.group).toBe("G");
        // The drawn row above the heading sorts after the leader, so bound by H's unit.
        expect(target.bounds).toEqual({ before: "m", after: "w" });
        const plan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target,
          pinnedOrder: ["m", "w", "n", "x"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["m", "f"],
            ["w", "h"],
            ["n", "p"],
            ["x", "t"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["m", "n", "w", "x"]),
        });
        expect(plan.kind).not.toBe("none");
      });

      it("heirs the stored successor when the leader moves above its own heading", () => {
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "n",
            successor: "w1",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          { kind: "thread", key: "m", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G" },
        ];
        // Drawn next is m, but the stored successor is w1: it takes the leader's place.
        expect(resolveSidebarDropTarget(listed, "n", "heading:G")?.heir).toBe("w1");
      });

      it("reorders within the working segment past a keyless member", () => {
        // Stored w1=h, w2=t, n=null: n draws first but holds no key, and sorts last stored.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w1",
            successor: "w2",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 2,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G", working: true },
          { kind: "thread", key: "w2", section: "pinned", group: "G", working: true },
        ];
        const target = resolveSidebarDropTarget(listed, "w2", "w1")!;
        // The keyless member across the heading is not part of the drop's segment.
        expect(target.above).toEqual([]);
        const plan = planSidebarThreadDrop({
          activeKey: "w2",
          activeSection: "pinned",
          target,
          pinnedOrder: ["n", "w1", "w2"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["w1", "h"],
            ["w2", "t"],
            ["n", null],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["w1", "w2"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const w2Key = plan.assignments.find((assignment) => assignment.id === "w2")?.orderKey;
        expect(w2Key !== undefined && w2Key < "h").toBe(true);
      });

      it("bounds a member leaving above its group by the stored leader", () => {
        const pinnedMember = (key: string, group: string): SidebarListItem => ({
          kind: "thread",
          key,
          section: "pinned",
          group,
        });
        // G's leader w draws below the heading; x is dragged out above the heading.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:H", section: "pinned", group: "H" },
          pinnedMember("m", "H"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w",
            successor: "n",
          },
          pinnedMember("n", "G"),
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 2,
          },
          pinnedMember("w", "G"),
          pinnedMember("x", "G"),
        ];
        const target = resolveSidebarDropTarget(listed, "x", "heading:G")!;
        expect(target.group).toBeNull();
        // The group it leaves still bounds by its stored leader, not the drawn-first member.
        expect(target.bounds).toEqual({ before: "m", after: "w" });
        const plan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target,
          pinnedOrder: ["m", "n", "w", "x"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["m", "f"],
            ["n", "p"],
            ["w", "h"],
            ["x", "t"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["m", "n", "w", "x"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const xKey = plan.assignments.find((assignment) => assignment.id === "x")?.orderKey;
        // Above the group's leader, so the drop reads above G.
        expect(xKey !== undefined && xKey > "f" && xKey < "h").toBe(true);
      });

      it("reorders within a keyless segment below the group's leader", () => {
        // Stored w=h, x=t, n1=null, n2=null; only w works, so n1 and n2 draw before it.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w",
            successor: "x",
          },
          { kind: "thread", key: "x", section: "pinned", group: "G" },
          { kind: "thread", key: "n1", section: "pinned", group: "G" },
          { kind: "thread", key: "n2", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w", section: "pinned", group: "G" },
        ];
        const target = resolveSidebarDropTarget(listed, "x", "n1")!;
        // Only keyless n1 draws above the drop, so the target carries the leader to anchor it.
        expect(target.above).toEqual(["n1"]);
        expect(target.leader).toBe("w");
        const plan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target,
          pinnedOrder: ["x", "n1", "n2", "w"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["w", "h"],
            ["x", "t"],
            ["n1", null],
            ["n2", null],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["w", "x", "n1"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const keys = new Map(plan.assignments.map(({ id, orderKey }) => [id, orderKey]));
        // n1 then x materialize above w's key, so they draw the n.
        const n1Key = keys.get("n1");
        const xKey = keys.get("x");
        expect(n1Key !== undefined && n1Key > "h").toBe(true);
        expect(xKey !== undefined && n1Key !== undefined && xKey > n1Key).toBe(true);
      });

      it("bounds a drop on the Working heading by the first working row", () => {
        // Stored n=h, w1=p, w2=t: n draws first, the working rows after the heading.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "n",
            successor: "w1",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 2,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G", working: true },
          { kind: "thread", key: "w2", section: "pinned", group: "G", working: true },
        ];
        const target = resolveSidebarDropTarget(listed, "w2", "group:pinned:G:working")!;
        expect(target.bounds).toEqual({ before: "n", after: "w1" });
        const plan = planSidebarThreadDrop({
          activeKey: "w2",
          activeSection: "pinned",
          target,
          pinnedOrder: ["n", "w1", "w2"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["n", "h"],
            ["w1", "p"],
            ["w2", "t"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["n", "w1", "w2"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const w2Key = plan.assignments.find((assignment) => assignment.id === "w2")?.orderKey;
        // Between n and w1: the preview put w2 above w1, and the key agrees.
        expect(w2Key !== undefined && w2Key > "h" && w2Key < "p").toBe(true);
      });

      it("keeps an idle-member reorder above Working unbounded", () => {
        // n2 sorts after the working row w1; a reorder between idle rows must still commit.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w1",
            successor: "n1",
          },
          { kind: "thread", key: "n1", section: "pinned", group: "G" },
          { kind: "thread", key: "n2", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G" },
        ];
        // Dragging n1 below n2 leaves the drop right above the heading.
        const target = resolveSidebarDropTarget(listed, "n1", "n2")!;
        expect(target.bounds).toEqual({ before: "n2", after: null });
        expect(target.heir).toBeUndefined();
        const plan = planSidebarThreadDrop({
          activeKey: "n1",
          activeSection: "pinned",
          target,
          // The order before the drag, so the no-op guard sees a real change.
          pinnedOrder: ["n1", "n2", "w1"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["n1", "q"],
            ["n2", "r"],
            ["w1", "p"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["n1", "n2", "w1"]),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        // Only the dragged row is written: no spurious heir write to n2.
        expect(plan.assignments.map(({ id }) => id)).not.toContain("n2");
      });

      it("bounds a join from another group above Working by the first working row", () => {
        // H's working x draws above G's heading; dropping it on idle n joins G below the heading.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:H", section: "pinned", group: "H" },
          {
            kind: "subgroup",
            key: "group:pinned:H:working",
            section: "pinned",
            group: "H",
            count: 1,
          },
          { kind: "thread", key: "x", section: "pinned", group: "H", working: true },
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w1",
            successor: "n",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G" },
        ];
        const target = resolveSidebarDropTarget(listed, "x", "n")!;
        expect(target.group).toBe("G");
        // x was drawn above the heading but belongs to H: it is not the idle segment's row.
        expect(target.bounds?.after).toBe("w1");
      });

      it("keeps an idle entrant from another group unbounded above Working", () => {
        // H's idle x joins G below the heading; the idle segment needs no upper bound.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:H", section: "pinned", group: "H" },
          { kind: "thread", key: "x", section: "pinned", group: "H" },
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "w",
            successor: "n",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          { kind: "thread", key: "w", section: "pinned", group: "G" },
        ];
        const target = resolveSidebarDropTarget(listed, "x", "n")!;
        expect(target.group).toBe("G");
        // Stored w=h, n=p: bounding by w would make the pair incompatible.
        expect(target.bounds).toEqual({ before: "n", after: null });
        const plan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target,
          pinnedOrder: ["x", "n", "w"],
          activeOrder: [],
          pinnedKeysById: new Map([
            ["x", "f"],
            ["n", "p"],
            ["w", "h"],
          ]),
          activeKeysById: new Map(),
          reorderableKeys: new Set(["x", "n", "w"]),
        });
        expect(plan.kind).not.toBe("none");
      });

      it("rejects a drop that the Working partition would immediately reverse", () => {
        // Stored idle n=h, working w1=p, w2=t; expanded draws n, Working, w1, w2.
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
            leader: "n",
            successor: "w1",
          },
          { kind: "thread", key: "n", section: "pinned", group: "G" },
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 2,
          },
          { kind: "thread", key: "w1", section: "pinned", group: "G", working: true },
          { kind: "thread", key: "w2", section: "pinned", group: "G", working: true },
        ];
        // Dropping idle n onto working w1 would persist new keys yet draw the original order.
        expect(resolveSidebarDropTarget(listed, "n", "w1")).toBeNull();
        // A working row dropped above the heading over an idle row is likewise reversed.
        expect(resolveSidebarDropTarget(listed, "w1", "n")).toBeNull();
      });

      it("never heirs a same-group thread from another section", () => {
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          {
            kind: "group",
            key: "heading:G",
            section: "pinned",
            group: "G",
          },
          { kind: "thread", key: "g1", section: "pinned", group: "G" },
          marker("pinned-divider"),
          row("a", "active"),
          marker("snoozed-header"),
          { kind: "thread", key: "g2", section: "snoozed", group: "G" },
        ];
        // The fallback stops at the section marker: `g2` keeps its snoozed place untouched.
        // Without the section filter it would take `g1`'s key and wake into Pinned.
        expect(resolveSidebarDropTarget(listed, "g1", "a")?.heir).toBeUndefined();
      });

      it("bounds a join below a Working heading by the group's outer unit", () => {
        const pinnedMember = (key: string, group?: string): SidebarListItem => ({
          kind: "thread",
          key,
          section: "pinned",
          ...(group === undefined ? {} : { group }),
        });
        const listed: readonly SidebarListItem[] = [
          marker("pinned-header"),
          { kind: "group", key: "heading:G", section: "pinned", group: "G" },
          pinnedMember("g1", "G"),
          pinnedMember("g2", "G"),
          {
            kind: "subgroup",
            key: "group:pinned:G:working",
            section: "pinned",
            group: "G",
            count: 1,
          },
          pinnedMember("w1", "G"),
          pinnedMember("x"),
        ];
        const target = resolveSidebarDropTarget(listed, "x", "w1")!;
        expect(target.group).toBe("G");
        // Nothing sits above the group, so the lower bound is the section start, not the drawn
        // member across the heading, whose key can sort above the upper bound.
        expect(target.bounds).toEqual({ before: null, after: "w1" });
        const keysById = new Map<string, string | null>([
          ["g1", "d"],
          ["g2", "p"],
          ["w1", "z"],
          ["x", "t"],
        ]);
        const plan = planSidebarThreadDrop({
          activeKey: "x",
          activeSection: "pinned",
          target,
          pinnedOrder: ["g1", "g2", "w1", "x"],
          activeOrder: [],
          pinnedKeysById: keysById,
          activeKeysById: new Map(),
          reorderableKeys: new Set(keysById.keys()),
        });
        expect(plan.kind).toBe("reorder-pinned");
        if (plan.kind !== "reorder-pinned") return;
        const xKey = plan.assignments.find((assignment) => assignment.id === "x")?.orderKey;
        expect(xKey !== undefined && xKey < "z").toBe(true);
        const sorted = [...keysById.entries()]
          .map(([id, key]) => ({
            id,
            key: plan.assignments.find((assignment) => assignment.id === id)?.orderKey ?? key,
          }))
          .sort((left, right) => (left.key! < right.key! ? -1 : 1));
        // The thread lands inside the group, which keeps its stored first and last members.
        expect(sorted[0]!.id).toBe("g1");
        expect(sorted.at(-1)!.id).toBe("w1");
      });

      it("drops at the visible edges of a collapsed group that shows only the open thread", () => {
        const collapsed = (open: string): readonly SidebarListItem[] => [
          marker("pinned-divider"),
          row("above", "active"),
          heading("A", true),
          ...["one", "two", "three"].map((key) => member(key, "A", key !== open)),
          row("below", "active"),
        ];
        // Below the visible row, the drop lands past the hidden rows that follow it.
        expect(resolveSidebarDropTarget(collapsed("two"), "above", "two")).toMatchObject({
          group: null,
          activeOrder: ["one", "two", "three", "above", "below"],
        });
        // Up onto a collapsed heading, the drop joins the group even with the open thread visible.
        expect(resolveSidebarDropTarget(collapsed("three"), "below", "heading:A")).toMatchObject({
          group: "A",
          activeOrder: ["above", "below", "one", "two", "three"],
        });
      });

      it("offers a new thread only where one can start, and names machines when they differ", () => {
        const local = EnvironmentId.make("local");
        const remote = EnvironmentId.make("remote");
        const offline = EnvironmentId.make("offline");
        const web = ProjectId.make("web");
        const destinations = (members: ReadonlyArray<readonly [EnvironmentId, string]>) =>
          threadGroupDestinations({
            members: members.map(([environmentId, projectId]) => ({
              environmentId,
              projectId: ProjectId.make(projectId),
            })),
            // The offline machine and the archived project take no new thread.
            projectLabel: ({ environmentId, projectId }) =>
              environmentId === offline || projectId === "archived" ? null : `Project ${projectId}`,
            environmentLabel: (environmentId) => `Machine ${environmentId}`,
          });

        // One place to start: the menu item opens its draft with no submenu.
        expect(
          destinations([
            [local, "web"],
            [local, "web"],
            [offline, "web"],
            [local, "archived"],
          ]),
        ).toEqual([
          {
            projectRef: { environmentId: local, projectId: web },
            projectLabel: "Project web",
            environmentLabel: null,
          },
        ]);
        expect(
          destinations([
            [local, "web"],
            [remote, "web"],
          ]).map((destination) => `${destination.projectLabel} on ${destination.environmentLabel}`),
        ).toEqual(["Project web on Machine local", "Project web on Machine remote"]);
      });

      it("moves a group as one block, past another group and never into it", () => {
        expect(resolveSidebarDropTarget(grouped, "heading:G", "s1")).toBeNull();
        expect(resolveSidebarDropTarget(grouped, "heading:G", "b")).toBeNull();
        expect(resolveSidebarDropTarget(grouped, "g1", "heading:G")).toBeNull();
        const open = grouped.map((item, index) =>
          index === 5 ? heading("H") : index === 6 ? member("h1", "H") : item,
        );
        expect(resolveSidebarDropTarget(open, "h1", "heading:H")).toMatchObject({ group: null });
        const target = resolveSidebarDropTarget(grouped, "heading:G", "heading:H")!;
        expect(target.activeOrder).toEqual(["h1", "g1", "g2", "a", "b", "c"]);
        const assignments = planSidebarGroupMove({
          members: ["g1", "g2"],
          target,
          keysById,
          reorderableKeys: writable,
        })!;
        const [first, second] = assignments.map(({ orderKey }) => orderKey);
        expect("m" < first! && first! < second!).toBe(true);
        expect(
          planSidebarGroupMove({
            members: ["g1", "g2"],
            target,
            keysById,
            reorderableKeys: new Set(["g1"]),
          }),
        ).toBeNull();
      });

      // regression: a pinned group also lists its unpinned members, which hold no pin key. A drop
      // beside one did nothing, and a drop of one on its own row pinned it and the members above.
      it("moves threads in a pinned group that has unpinned members", () => {
        const thread = (id: string, hour: number, pinOrderKey: string | null, group?: string) => ({
          id,
          createdAt: `2026-03-09T0${hour}:00:00.000Z`,
          pinnedAt: pinOrderKey === null ? null : "2026-03-10T00:00:00.000Z",
          pinOrderKey,
          group: group === undefined ? null : { id: group, name: group },
        });
        const threads = [
          thread("p1", 1, "f"),
          thread("g1", 2, "h", "G"),
          thread("g2", 4, "p", "G"),
          thread("u1", 0, null, "G"),
          thread("u2", 6, null, "G"),
          // Another machine gave this pin the key of g1. Equal keys order by id: g1, g1b, g2.
          thread("g1b", 7, "h"),
        ];
        const listPinned = (rows: typeof threads) => {
          const pinned = rows.filter((entry) => entry.pinnedAt !== null);
          placePinnedGroups(
            pinned,
            rows.filter((entry) => entry.pinnedAt === null),
          );
          return adjacentGroupMembers(sortPinnedThreadsByOrderKey(pinned)).map((entry) => entry.id);
        };
        const listed = listPinned(threads);
        expect(listed).toEqual(["p1", "g1", "g2", "u1", "u2", "g1b"]);
        const member = (key: string) =>
          ({ kind: "thread", key, section: "pinned", group: "G" }) as const;
        const list = [
          marker("pinned-header"),
          row("p1", "pinned"),
          { kind: "group", key: "heading", section: "pinned", group: "G" } as const,
          ...listed.slice(1, -1).map(member),
          row("g1b", "pinned"),
          marker("pinned-divider"),
        ];
        /** Drops `drag` on `over`, and checks that the sort lists the order the drop shows. */
        const drop = (drag: string, over: string) => {
          const target = resolveSidebarDropTarget(list, drag, over)!;
          const plan = planSidebarThreadDrop({
            activeKey: drag,
            activeSection: drag.startsWith("u") ? "active" : "pinned",
            target,
            pinnedOrder: listed,
            activeOrder: [],
            pinnedKeysById: new Map(threads.map((entry) => [entry.id, entry.pinOrderKey])),
            activeKeysById: new Map(),
            reorderableKeys: new Set(listed),
          });
          const keys = new Map(
            (plan.kind === "reorder-pinned"
              ? plan.assignments
              : plan.kind === "pin" && plan.orderKey !== undefined
                ? [{ id: drag, orderKey: plan.orderKey }, ...plan.extraAssignments]
                : []
            ).map(({ id, orderKey }) => [id, orderKey]),
          );
          // The sidebar pins an unpinned thread that takes a key.
          const dropped = threads.map((entry) => {
            const pinOrderKey = keys.get(entry.id);
            return pinOrderKey === undefined
              ? entry
              : { ...entry, pinnedAt: "2026-03-11T00:00:00.000Z", pinOrderKey };
          });
          expect(listPinned(dropped)).toEqual(target.pinnedOrder);
          return { order: target.pinnedOrder.join(" "), wrote: [...keys.keys()].sort() };
        };
        expect(drop("u1", "u2")).toEqual({ order: "p1 g1 g2 u2 u1 g1b", wrote: ["u1", "u2"] });
        // The first member leaves its place: the next member takes a key that holds it, above g1b.
        expect(drop("g1", "u1")).toEqual({
          order: "p1 g2 u1 g1 u2 g1b",
          wrote: ["g1", "g2", "u1"],
        });
        // A drop on its own row moves nothing, so it pins nothing.
        expect(drop("u2", "u2")).toEqual({ order: "p1 g1 g2 u1 u2 g1b", wrote: [] });
      });

      // regression: the list holds a hidden placeholder before the first Active row. A drop on it
      // lost the row below as a bound, so the keys sorted the group below every other thread.
      it("keeps the first row as a bound when a drop lands on the marker above it", () => {
        const listed = [...grouped.slice(0, 2), marker("active-placeholder"), ...grouped.slice(2)];
        const top = sidebarMarkerId("active-placeholder");
        const target = resolveSidebarDropTarget(listed, "heading:H", top)!;
        expect(target.activeOrder).toEqual(["h1", "g1", "g2", "a", "b", "c"]);
        expect(target.bounds).toEqual({ before: null, after: "g1" });
        const [first] = planSidebarGroupMove({
          members: ["h1"],
          target,
          keysById,
          reorderableKeys: writable,
        })!.map(({ orderKey }) => orderKey);
        expect(first! < keysById.get("g1")!).toBe(true);
        // An ungrouped thread stays below every group.
        expect(resolveSidebarDropTarget(listed, "c", top)).toBeNull();
      });
    });

    describe("reordering with cached offline configuration", () => {
      const onlineEnvironmentId = EnvironmentId.make("online");
      const offlineEnvironmentId = EnvironmentId.make("offline");
      const serverConfigs = new Set([onlineEnvironmentId, offlineEnvironmentId]);
      const thread = (
        id: string,
        environmentId = onlineEnvironmentId,
        key: string | null = null,
      ) => ({
        id: ThreadId.make(id),
        environmentId,
        createdAt: `2026-03-09T${id === "offline" ? "12" : id === "online" ? "11" : "10"}:00:00.000Z`,
        activeOrderKey: key,
        pinOrderKey: key,
      });
      const keyOf = (entry: ReturnType<typeof thread>) =>
        scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id));
      const planDrop = (input: {
        section: "active" | "pinned";
        rows: ReturnType<typeof thread>[];
        moved: ReturnType<typeof thread>;
        order: ReturnType<typeof thread>[];
        from?: "active" | "pinned";
        connectedEnvironmentIds?: EnvironmentId[];
      }) => {
        const writable = resolveSidebarReorderableThreadKeys({
          threads: input.rows,
          serverConfigs,
          connectedEnvironmentIds: input.connectedEnvironmentIds ?? [onlineEnvironmentId],
        });
        const sort = (rows: typeof input.rows) =>
          input.section === "active"
            ? sortActiveThreadsByOrderKey(rows)
            : sortPinnedThreadsByOrderKey(rows);
        const originalOrder = sort(input.rows).map(keyOf);
        const targetOrder = input.order.map(keyOf);
        const keysById = new Map(
          input.rows.map((entry) => [
            keyOf(entry),
            input.section === "active" ? activeThreadSortKey(entry) : entry.pinOrderKey,
          ]),
        );
        const plan = planSidebarThreadDrop({
          activeKey: keyOf(input.moved),
          activeSection: input.from ?? input.section,
          target: { section: input.section, pinnedOrder: targetOrder, activeOrder: targetOrder },
          pinnedOrder: originalOrder,
          activeOrder: originalOrder,
          pinnedKeysById: keysById,
          activeKeysById: keysById,
          reorderableKeys: writable,
        });
        const assignments =
          plan.kind === "move-active" || plan.kind === "reorder-pinned"
            ? plan.assignments
            : plan.kind === "pin"
              ? [
                  ...plan.extraAssignments,
                  ...(plan.orderKey === undefined
                    ? []
                    : [{ id: keyOf(input.moved), orderKey: plan.orderKey }]),
                ]
              : [];
        const assignedKeys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
        const actualOrder = sort(
          input.rows.map((entry) => ({
            ...entry,
            activeOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.activeOrderKey,
            pinOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.pinOrderKey,
          })),
        ).map(keyOf);

        return { plan, assignments, actualOrder, targetOrder };
      };

      it.each(["active", "pinned"] as const)("preserves a keyed offline bound in %s", (section) => {
        const bound = thread("offline", offlineEnvironmentId, "m");
        const moved = thread("online", onlineEnvironmentId, "t");
        const result = planDrop({ section, rows: [bound, moved], moved, order: [moved, bound] });

        expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });

      it("splits matching pin keys without writing to the offline environment", () => {
        const offline = thread("a", offlineEnvironmentId, "m");
        const online = thread("b", onlineEnvironmentId, "m");
        const moved = thread("c", onlineEnvironmentId, "z");
        const result = planDrop({
          section: "pinned",
          rows: [offline, online, moved],
          moved,
          order: [offline, moved, online],
        });
        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved), keyOf(online)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });
    });
  });
});

describe("resolveSidebarRouteReveal", () => {
  const scopedProjectKeys = new Set(["environment-test:project-scoped"]);
  const hidden = makeThreadFixture({ projectId: ProjectId.make("project-other") });
  const hiddenKey = "environment-test:thread-test";
  const findThread = (key: string) => (key === hiddenKey ? hidden : undefined);

  it("widens the scope for a newly opened thread the scope hides", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });
});

describe("groupSidebarThreadsByProject", () => {
  it("puts each thread in its project's folder and drops empty projects unless kept", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const t3code = ProjectId.make("t3code");
    const t3codeRemote = ProjectId.make("t3code-remote");
    const fleet = ProjectId.make("fleet");
    const thread = (id: string, environmentId: EnvironmentId, projectId: ProjectId) => ({
      id,
      environmentId,
      projectId,
    });
    const groups = [
      {
        projectKey: "t3code",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: t3code },
          { environmentId: remoteEnvironmentId, projectId: t3codeRemote },
        ],
      },
      {
        projectKey: "fleet",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: fleet }],
      },
      {
        projectKey: "notes",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: ProjectId.make("notes") },
        ],
      },
    ];

    const threads = [
      thread("a", localEnvironmentId, t3code),
      thread("orphan", localEnvironmentId, ProjectId.make("deleted")),
      thread("b", remoteEnvironmentId, t3codeRemote),
    ];
    const summarize = (keepEmpty: (group: (typeof groups)[number]) => boolean) =>
      groupSidebarThreadsByProject(groups, threads, keepEmpty).map((folder) => ({
        projectKey: folder.group.projectKey,
        threads: folder.threads.map((entry) => entry.id),
      }));

    expect(summarize(() => true)).toEqual([
      { projectKey: "t3code", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
      { projectKey: "notes", threads: [] },
    ]);
    expect(summarize(() => false)).toEqual([{ projectKey: "t3code", threads: ["a", "b"] }]);
    // A pinned project keeps its empty folder while other empty projects drop out.
    expect(summarize((group) => group.projectKey === "fleet")).toEqual([
      { projectKey: "t3code", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
    ]);
  });
});

describe("shouldCreateNewThreadInCurrentProject", () => {
  it("opens the picker when several projects are open, or only archived ones exist", () => {
    expect(shouldCreateNewThreadInCurrentProject(false, 2, 3)).toBe(false);
    expect(shouldCreateNewThreadInCurrentProject(false, 0, 2)).toBe(false);
    expect(shouldCreateNewThreadInCurrentProject(false, 1, 3)).toBe(true);
    expect(shouldCreateNewThreadInCurrentProject(false, 0, 0)).toBe(true);
    expect(shouldCreateNewThreadInCurrentProject(true, 0, 0)).toBe(false);
  });
});

describe("resolveScopedNewThreadProjectRef", () => {
  const local = { environmentId: "env-local", projectId: "api" };
  const remote = { environmentId: "env-remote", projectId: "api-remote" };
  const api = { environmentId: "env-local", id: "api", memberProjectRefs: [local, remote] };
  const viewedWeb = { environmentId: "env-local", projectId: "web" };

  it("starts in the one scoped project even while another project's thread is open", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: viewedWeb,
      }),
    ).toBe(local);
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: null,
      }),
    ).toBe(local);
  });

  it("keeps the viewed thread's environment when that thread is in the scoped project", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: { environmentId: "env-remote", projectId: "api-remote" },
      }),
    ).toBe(remote);
  });
});

describe("applySidebarThreadDrop", () => {
  it("settling a group origin dragged below another group keeps the group below it", () => {
    const groupA = { id: "a", name: "A" };
    const groupB = { id: "b", name: "B" };
    const lifecycle = {
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      snoozedAt: null,
      snoozedUntil: null,
      settledAt: null,
      settledOverride: null,
      unsettledAt: null,
    };
    const b1 = { ...lifecycle, id: "b1", createdAt: "2026-06-02T09:00:00.000Z", group: groupB };
    // Reopened after B formed, then its heading was dragged below B.
    const a1 = {
      ...lifecycle,
      id: "a1",
      createdAt: "2026-06-01T09:00:00.000Z",
      settledOverride: "active" as const,
      unsettledAt: "2026-06-03T09:00:00.000Z",
      activeOrderKey: pinOrderKeyBetween(activeThreadSortKey(b1), null)!,
      activeOrderAt: "2026-06-04T09:00:00.000Z",
      group: groupA,
    };
    const a2 = { ...lifecycle, id: "a2", createdAt: "2026-06-05T09:00:00.000Z", group: groupA };
    expect(sortActiveThreadsByOrderKey([a1, b1, a2]).map((thread) => thread.id)).toEqual([
      "b1",
      "a1",
      "a2",
    ]);

    const settled = applySidebarThreadDrop(a1, "settled", "2026-06-06T09:00:00.000Z");
    expect(
      sortActiveThreadsByOrderKey([b1, a2], undefined, [settled, b1, a2]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["b1", "a2"]);
  });
});
