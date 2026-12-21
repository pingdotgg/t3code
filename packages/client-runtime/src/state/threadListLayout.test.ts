import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  threadListRowsAreEqual,
  threadGroupHeadingsEqual,
  threadTitleActions,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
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

  it("groups settled threads by project folder, counts unloaded/orphans, and skips ThreadGroup outlines", () => {
    const envId = settledOpen!.environmentId;
    const projA = ProjectId.make("proj-a");
    const projB = ProjectId.make("proj-b");
    const projC = ProjectId.make("proj-c");
    const projEmpty = ProjectId.make("proj-empty");
    const projOrphan = ProjectId.make("proj-orphan");
    const settledAt = (day: number) => `2026-05-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    const makeSettled = (
      id: string,
      projectId: ProjectId,
      day: number,
      group: { id: string; name: string } | null = null,
    ) => ({
      ...settledOther!,
      id: ThreadId.make(id),
      projectId,
      settledOverride: "settled" as const,
      settledAt: settledAt(day),
      group,
    });

    const threads = [
      makeSettled("a-1", projA, 20, { id: "g-a", name: "Group A" }),
      makeSettled("a-2", projA, 19, { id: "g-a", name: "Group A" }),
      makeSettled("a-3-older-open", projA, 5),
      makeSettled("b-1", projB, 18),
      makeSettled("b-2-open", projB, 17),
      makeSettled("orphan-1", projOrphan, 16),
    ];

    const settledProjectFolders = [
      {
        key: "folder-a",
        memberProjectRefs: [{ environmentId: envId, projectId: projA }],
        expanded: true,
        visibleCount: 1,
        unloadedCount: 2,
        isListedSettled: (t: { id: ThreadId }) => t.id !== "a-3-older-open",
      },
      {
        key: "folder-b",
        memberProjectRefs: [{ environmentId: envId, projectId: projB }],
        expanded: false,
        visibleCount: 0,
        unloadedCount: 1,
      },
      {
        key: "folder-c",
        memberProjectRefs: [{ environmentId: envId, projectId: projC }],
        expanded: true,
        visibleCount: 25,
        unloadedCount: 8,
        loading: true,
      },
      {
        key: "folder-empty",
        memberProjectRefs: [{ environmentId: envId, projectId: projEmpty }],
        expanded: false,
        visibleCount: 0,
        unloadedCount: 0,
      },
    ];

    const closed = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: false,
      selectedThreadKey: `${envId}:b-2-open`,
      settledProjectFolders,
    });
    expect(closed).toMatchObject({
      settledCount: 17,
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      settledProjectFolders: null,
    });
    expect(
      closed.items.map((item) => [item.thread.id, item.variant, item.inProjectFolder]),
    ).toEqual([["b-2-open", "slim", undefined]]);
    const closedRows = buildThreadListRowItems({
      ...closed,
      pendingTasks: [],
      settledShelfExpanded: false,
    });
    expect(closedRows.map((r) => r.key)).toEqual([
      "list-settled-shelf",
      `list-thread:${envId}:b-2-open`,
    ]);

    const expanded = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: true,
      selectedThreadKey: `${envId}:a-3-older-open`,
      settledProjectFolders,
    });
    expect(expanded).toMatchObject({
      settledCount: 17,
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      groupHeadings: [],
    });
    expect(expanded.settledProjectFolders).toEqual([
      {
        key: "folder-a",
        expanded: true,
        startIndex: 0,
        rowCount: 2,
        totalCount: 5,
        listedCount: 2,
        hiddenCount: 3,
        loading: false,
        failed: false,
      },
      {
        key: "folder-b",
        expanded: false,
        startIndex: 2,
        rowCount: 0,
        totalCount: 3,
        listedCount: 2,
        hiddenCount: 3,
        loading: false,
        failed: false,
      },
      {
        key: "folder-c",
        expanded: true,
        startIndex: 2,
        rowCount: 0,
        totalCount: 8,
        listedCount: 0,
        hiddenCount: 8,
        loading: true,
        failed: false,
      },
    ]);
    expect(
      expanded.items.map((item) => [
        item.thread.id,
        item.variant,
        item.inProjectFolder,
        item.outline,
      ]),
    ).toEqual([
      ["a-1", "slim", true, undefined],
      ["a-3-older-open", "slim", true, undefined],
      ["orphan-1", "slim", undefined, undefined],
    ]);

    const expandedRows = buildThreadListRowItems({
      ...expanded,
      pendingTasks: [],
      settledShelfExpanded: true,
    });
    expect(expandedRows.map((row) => row.key)).toEqual([
      "list-settled-shelf",
      "list-settled-project-folder:folder-a",
      `list-thread:${envId}:a-1`,
      `list-thread:${envId}:a-3-older-open`,
      "list-settled-project-folder-more:folder-a",
      "list-settled-project-folder:folder-b",
      "list-settled-project-folder:folder-c",
      "list-settled-project-folder-more:folder-c",
      `list-thread:${envId}:orphan-1`,
    ]);

    const bOpenLayout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: true,
      selectedThreadKey: `${envId}:b-2-open`,
      settledProjectFolders: [
        {
          key: "folder-b",
          memberProjectRefs: [{ environmentId: envId, projectId: projB }],
          expanded: false,
          visibleCount: 0,
          unloadedCount: 0,
        },
      ],
    });
    const bOpenRows = buildThreadListRowItems({
      ...bOpenLayout,
      pendingTasks: [],
      settledShelfExpanded: true,
    });
    expect(bOpenRows.map((row) => row.key)).toEqual([
      "list-settled-shelf",
      "list-settled-project-folder:folder-b",
      `list-thread:${envId}:b-2-open`,
      `list-thread:${envId}:a-1`,
      `list-thread:${envId}:a-2`,
      `list-thread:${envId}:orphan-1`,
      `list-thread:${envId}:a-3-older-open`,
    ]);
  });

  it("compares settled project folder rows and inProjectFolder flag in threadListRowsAreEqual", () => {
    const folderA = {
      type: "list-settled-project-folder" as const,
      key: "list-settled-project-folder:a",
      folderKey: "a",
      expanded: false,
      totalCount: 5,
      hiddenCount: 5,
      disabled: false,
    };
    expect(threadListRowsAreEqual(folderA, { ...folderA })).toBe(true);
    expect(threadListRowsAreEqual(folderA, { ...folderA, expanded: true })).toBe(false);
    expect(threadListRowsAreEqual(folderA, { ...folderA, totalCount: 6 })).toBe(false);

    const moreA = {
      type: "list-settled-project-folder-more" as const,
      key: "list-settled-project-folder-more:a",
      folderKey: "a",
      hiddenCount: 4,
      loading: false,
      failed: false,
    };
    expect(threadListRowsAreEqual(moreA, { ...moreA })).toBe(true);
    expect(threadListRowsAreEqual(moreA, { ...moreA, loading: true })).toBe(false);
    expect(threadListRowsAreEqual(moreA, { ...moreA, failed: true })).toBe(false);

    const rowBase = {
      type: "list-thread" as const,
      key: `list-thread:${settledOpen!.environmentId}:${settledOpen!.id}`,
      item: {
        thread: settledOpen!,
        variant: "slim" as const,
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: true,
      },
      snoozeWakeLabelText: undefined,
      timeLabel: "1m",
      snoozePresetMinute: undefined,
      showTrailingDivider: false,
      hasQueuedMessages: false,
      canMoveUp: false,
      canMoveDown: false,
    };
    expect(
      threadListRowsAreEqual(rowBase, {
        ...rowBase,
        item: { ...rowBase.item, inProjectFolder: true },
      }),
    ).toBe(false);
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
});
