import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  threadTitleRowActions,
  routesAfterThreadRemoval,
  threadRemovalLookup,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers title menu actions only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();

  const resetAt = "2026-06-02T01:00:00.000Z";
  const limited = {
    ...thread,
    snoozedUntil: resetAt,
    snoozedAt: NOW,
    runtime: {
      ...thread.runtime!,
      status: "failed" as const,
      lastErrorClass: "usage_limit" as const,
      usageLimitResetAt: resetAt,
    },
    limitRecovery: { runId: thread.latestRun!.runId, resetAt, snooze: true, autoResume: false },
  };
  expect(threadTitleActions({ ...limited, limitRecovery: null }, NOW)?.primary).toBe(
    "unsnoozeThread",
  );
  expect(threadTitleActions({ ...limited, pinnedAt: NOW }, NOW)?.pin).toBeNull();
  expect(threadTitleActions(limited, NOW)).toEqual({
    pin: null,
    primary: null,
    snooze: false,
    settleSnoozed: false,
  });
});

it("offers the row's other actions in the title menu only where they work", () => {
  const permitted = { operate: true, share: true };
  const enabled = { threadAutoSettleOptOut: true };
  const finished = threadTitleRowActions(
    settledOther!,
    { threadAutoSettleOptOut: false },
    permitted,
  );
  expect(finished).toContain("mark-unread");
  expect(finished).not.toContain("auto-settle");
  expect(finished).toContain("share-guest");
  const running = threadTitleRowActions(active!, enabled, permitted);
  expect(running).not.toContain("mark-unread");
  expect(running).toContain("auto-settle");
  expect(running).toContain("share-guest");
  expect(threadTitleRowActions(active!, enabled, { ...permitted, share: false })).not.toContain(
    "share-guest",
  );
  expect(threadTitleRowActions(active!, enabled, { ...permitted, operate: false })).toEqual([]);
});

it("leaves the removed thread and its pages without losing independent forks", () => {
  const environmentId = EnvironmentId.make("here");
  const threadId = ThreadId.make("parent");
  const parent = { name: "Thread", params: { environmentId, threadId } };
  const child = { name: "Thread", params: { environmentId, threadId: ThreadId.make("child") } };
  const other = {
    name: "Thread",
    params: { environmentId: EnvironmentId.make("there"), threadId },
  };
  const pages = [
    "ThreadFile",
    "ThreadPullRequests",
    "GitOverview",
    "HtmlRender",
    "NativeChildWork",
    "LinkedThread",
    "LinkedThreadFullscreen",
    "McpApp",
  ].map((name) => ({ name, params: parent.params }));
  const forkApps = ["McpApp", "ThreadMcpApp"].map((name) => ({
    name,
    params: { ...parent.params, threadId: ThreadId.make("source"), conversationThreadId: threadId },
  }));
  const inherited = {
    name: "McpApp",
    params: { ...parent.params, conversationThreadId: child.params.threadId },
  };
  const pr = { name: "PullRequest", params: { environmentId, number: 42 } };
  const stack = [other, parent, child, ...pages, pr, ...forkApps, inherited, parent, parent];
  const fork = {
    parentThreadId: threadId,
    rootThreadId: threadId,
    relationshipToParent: "fork" as const,
  };
  const source = ThreadId.make("source");
  const root = { ...fork, parentThreadId: source };
  const keep = (action: "archive" | "delete", lineage: NonNullable<typeof active>["lineage"]) =>
    routesAfterThreadRemoval(stack, parent.params, action, (id) => ({
      lineage: id === threadId ? root : lineage,
    }));
  const agent = { ...fork, relationshipToParent: "subagent" as const };
  expect(keep("delete", fork)).toEqual([other, child, pr]);
  expect(keep("delete", agent)).toEqual([other, pr]);
  expect(keep("archive", agent)).toEqual([other, child, pr]);
  expect(keep("archive", fork)).toEqual([other, child, pr, inherited]);
  const sideChat = { ...fork, sideChat: true };
  expect(keep("archive", sideChat)).toEqual([other, pr]);
  const unrelated = { ...fork, parentThreadId: ThreadId.make("unrelated") };
  expect(
    routesAfterThreadRemoval([...forkApps, parent], parent.params, "delete", () => ({
      lineage: unrelated,
    })),
  ).toEqual(forkApps);

  const registry = AtomRegistry.make();
  const side = child.params.threadId;
  const worker = ThreadId.make("worker");
  const missing = ThreadId.make("archived");
  const nested = { name: "Thread", params: { environmentId, threadId: ThreadId.make("nested") } };
  const rows = [
    { id: threadId, lineage: root },
    { id: side, lineage: sideChat, runningSubagentCount: 1 },
    { id: worker, lineage: agent },
    { id: nested.params.threadId, lineage: { ...agent, parentThreadId: missing } },
  ].map((row) => ({ ...row, creationSource: "mobile" as const }));
  const native = {
    id: ThreadId.make("native"),
    lineage: { ...agent, parentThreadId: side },
    creationSource: "provider",
    activityRunStatus: "running",
  } as const;
  const threads = Atom.make([...rows, native]);
  const shell = Atom.family((id: ThreadId) =>
    Atom.make((get) => get(threads).find((row) => row.id === id) ?? null),
  );
  const tasks = Atom.make<
    ReadonlyArray<
      Pick<
        OrchestrationV2Subagent,
        "id" | "threadId" | "childThreadId" | "remoteChild" | "origin" | "status"
      >
    >
  >([]);
  const detail = Atom.family((id: ThreadId) =>
    Atom.make((get) => ({
      projection: {
        updatedAt: DateTime.makeUnsafe(NOW),
        thread: { lineage: id === worker ? agent : sideChat },
        subagents: get(tasks),
      },
    })),
  );
  const lookup = threadRemovalLookup(
    registry,
    environmentId,
    {
      threadShellAtom: ({ threadId }) => shell(threadId),
      environmentThreadsAtom: () => threads,
    },
    { threadAtom: ({ threadId }) => detail(threadId) },
  );
  const archive = () =>
    routesAfterThreadRemoval([child, inherited, parent], parent.params, "archive", lookup);
  expect(archive()).toEqual([]);
  registry.set(threads, rows);
  expect(archive()).toEqual([child, inherited]);
  const release = registry.mount(detail(side));
  expect(archive()).toEqual([child, inherited]);
  const task = {
    id: NodeId.make("new-task"),
    threadId: side,
    childThreadId: missing,
    origin: "app_owned",
    status: "running",
  } as const;
  const remote = {
    ...task,
    id: NodeId.make("remote"),
    childThreadId: null,
    remoteChild: { ...other.params, label: "Remote" },
  };
  registry.set(tasks, [remote, { ...remote, status: "pending" }]);
  expect(archive()).toEqual([]);
  const updatedAt = DateTime.makeUnsafe("2026-06-02T00:00:01.000Z");
  const setNewerCount = (count?: number) => {
    const source = count == null ? { updatedAt } : { updatedAt, runningSubagentCount: count };
    registry.set(
      threads,
      rows.map((row) =>
        row.runningSubagentCount != null
          ? { ...row, source, runningSubagentCount: count ?? 0 }
          : row,
      ),
    );
  };
  setNewerCount(1);
  expect(archive()).toEqual([child, inherited]);
  const pendingBackgroundTasks = [
    { kind: "subagent", taskId: task.id, childThreadId: missing },
  ] as const;
  registry.set(
    threads,
    rows.map((row) => (row.id === side ? { ...row, pendingBackgroundTasks } : row)),
  );
  expect(archive()).toEqual([child, inherited]);
  registry.set(tasks, [remote, { ...task, status: "completed" }]);
  expect(archive()).toEqual([]);
  registry.set(tasks, [{ ...task, origin: "provider_native" }]);
  expect(archive()).toEqual([]);
  registry.set(tasks, [task]);
  expect(archive()).toEqual([child, inherited]);
  setNewerCount();
  expect(archive()).toEqual([child, inherited]);
  setNewerCount(0);
  expect(archive()).toEqual([]);
  const remove = () =>
    routesAfterThreadRemoval([nested, child, parent], parent.params, "delete", lookup);
  expect(remove()).toEqual([]);
  registry.set(
    threads,
    rows.filter((row) => row.id !== side),
  );
  expect(remove()).toEqual([]);
  registry.set(tasks, [{ ...task, threadId: ThreadId.make("sibling") }]);
  expect(remove()).toEqual([nested]);
  const releaseWorker = registry.mount(detail(worker));
  registry.set(tasks, [{ ...task, threadId: worker }]);
  expect(remove()).toEqual([]);
  releaseWorker();
  expect(registry.getNodes().has(detail(missing))).toBe(false);
  release();
  registry.dispose();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});
