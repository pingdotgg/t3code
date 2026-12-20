import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts";

import {
  buildBotSupervisionPatch,
  filterNonBotProjects,
  isBotThread,
  isThreadSupervisedByBot,
  selectBotSupervisedThreads,
} from "../lib/bot";
import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("exposes pause and resume Bot supervision actions with custom name and respects manage permission", () => {
    const pauseItems = buildThreadActionMenuItems({
      ...baseState,
      botSupervision: { isSupervised: true, botName: "哈基米", canManage: true },
    });
    expect(pauseItems.find((item) => item.id === "bot:pause")).toMatchObject({
      id: "bot:pause",
      label: "Pause 哈基米 supervision",
      icon: "eye-off",
      disabled: false,
    });
    expect(pauseItems.find((item) => item.id === "bot:resume")).toBeUndefined();

    const resumeItems = buildThreadActionMenuItems({
      ...baseState,
      botSupervision: { isSupervised: false, canManage: false },
    });
    expect(resumeItems.find((item) => item.id === "bot:resume")).toMatchObject({
      id: "bot:resume",
      label: "Resume Bot supervision",
      icon: "compass",
      disabled: true,
    });
    expect(resumeItems.find((item) => item.id === "bot:pause")).toBeUndefined();
  });

  it("computes pause and resume supervision patches for global and opt-in modes", () => {
    const threadA = ThreadId.make("thread-a");
    const threadB = ThreadId.make("thread-b");

    const globalSettings = {
      botGlobalSupervision: true,
      botExcludedThreadIds: [],
      botWatchedThreadIds: [threadA, threadB],
    };
    const pausedGlobal = buildBotSupervisionPatch(globalSettings, threadA, "pause");
    expect(pausedGlobal).toEqual({
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [threadB],
    });
    expect(isThreadSupervisedByBot(threadA, { ...globalSettings, ...pausedGlobal })).toBe(false);

    const resumedGlobal = buildBotSupervisionPatch(
      { ...globalSettings, ...pausedGlobal },
      threadA,
      "resume",
    );
    expect(resumedGlobal).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [threadB],
    });
    expect(isThreadSupervisedByBot(threadA, { ...globalSettings, ...resumedGlobal })).toBe(true);

    const optInSettings = {
      botGlobalSupervision: false,
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [threadB],
    };
    const resumedOptIn = buildBotSupervisionPatch(optInSettings, threadA, "resume");
    expect(resumedOptIn).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [threadB, threadA],
    });
    expect(isThreadSupervisedByBot(threadA, { ...optInSettings, ...resumedOptIn })).toBe(true);

    const pausedOptIn = buildBotSupervisionPatch(
      { ...optInSettings, ...resumedOptIn },
      threadA,
      "pause",
    );
    expect(pausedOptIn).toEqual({
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [threadB],
    });
    expect(isThreadSupervisedByBot(threadA, { ...optInSettings, ...pausedOptIn })).toBe(false);
  });

  it("excludes standalone Bot projects from new-thread project lists, including a Bot-only scratch container", () => {
    const envId = EnvironmentId.make("env:local");
    const scratchProjectId = ProjectId.make("proj:scratch");
    const legacyBotProjectId = ProjectId.make("proj:bot");
    const appProjectId = ProjectId.make("proj:app");
    const botThreadId = ThreadId.make("bot:1");
    const appThreadId = ThreadId.make("thread:app:1");
    const serverConfigs = new Map([
      [
        envId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
          },
        },
      ],
    ]);
    const filtered = filterNonBotProjects(
      [
        {
          environmentId: envId,
          id: scratchProjectId,
          title: "No project",
          workspaceRoot: "/Users/dev/.t3/scratch",
          isScratch: true,
        },
        {
          environmentId: envId,
          id: legacyBotProjectId,
          title: "Bot",
          workspaceRoot: "/Users/dev/.t3/bot",
        },
        {
          environmentId: envId,
          id: appProjectId,
          title: "server",
          workspaceRoot: "/Users/dev/code/server",
        },
      ],
      [
        { environmentId: envId, id: botThreadId, projectId: scratchProjectId, archivedAt: null },
        { environmentId: envId, id: appThreadId, projectId: appProjectId, archivedAt: null },
      ],
      serverConfigs,
    );
    expect(filtered.map((project) => project.id)).toEqual([appProjectId]);
  });

  it("hides a stored Bot thread and its project after the assistant is turned off", () => {
    const envId = EnvironmentId.make("env:local");
    const botProjectId = ProjectId.make("proj:bot");
    const appProjectId = ProjectId.make("proj:app");
    const botThreadId = ThreadId.make("thread:bot:stored");
    const appThreadId = ThreadId.make("thread:app:1");
    const serverConfigs = new Map([
      [
        envId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: false,
            botThreadId,
          },
        },
      ],
    ]);
    expect(
      isBotThread({ environmentId: envId, id: botThreadId, archivedAt: null }, serverConfigs),
    ).toBe(true);
    expect(
      isBotThread(
        { environmentId: envId, id: ThreadId.make("bot:legacy"), archivedAt: null },
        serverConfigs,
      ),
    ).toBe(true);
    const filtered = filterNonBotProjects(
      [
        {
          environmentId: envId,
          id: botProjectId,
          title: "哈基米",
          workspaceRoot: "/Users/dev/repo/.t3/bot",
        },
        {
          environmentId: envId,
          id: appProjectId,
          title: "t3code",
          workspaceRoot: "/Users/dev/repo",
        },
      ],
      [
        { environmentId: envId, id: botThreadId, projectId: botProjectId, archivedAt: null },
        { environmentId: envId, id: appThreadId, projectId: appProjectId, archivedAt: null },
      ],
      serverConfigs,
    );
    expect(filtered.map((project) => project.id)).toEqual([appProjectId]);
  });

  it("filters a renamed .t3/bot fallback project with no Bot thread", () => {
    const envId = EnvironmentId.make("env:local");
    const botProjectId = ProjectId.make("proj:bot");
    const serverConfigs = new Map([
      [
        envId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: false,
            botThreadId: null,
          },
        },
      ],
    ]);
    expect(
      filterNonBotProjects(
        [
          {
            environmentId: envId,
            id: botProjectId,
            title: "哈基米",
            workspaceRoot: "/Users/dev/repo/.t3/bot",
          },
        ],
        [],
        serverConfigs,
      ),
    ).toEqual([]);
  });

  it("keeps the scratch container when an ordinary thread also lives in it", () => {
    const envId = EnvironmentId.make("env:local");
    const scratchProjectId = ProjectId.make("proj:scratch");
    const botThreadId = ThreadId.make("bot:1");
    const scratchThreadId = ThreadId.make("thread:scratch:1");
    const serverConfigs = new Map([
      [
        envId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            botEnabled: true,
            botThreadId,
          },
        },
      ],
    ]);
    const filtered = filterNonBotProjects(
      [
        {
          environmentId: envId,
          id: scratchProjectId,
          title: "No project",
          workspaceRoot: "/Users/dev/.t3/scratch",
          isScratch: true,
        },
      ],
      [
        { environmentId: envId, id: botThreadId, projectId: scratchProjectId, archivedAt: null },
        {
          environmentId: envId,
          id: scratchThreadId,
          projectId: scratchProjectId,
          archivedAt: null,
        },
      ],
      serverConfigs,
    );
    expect(filtered.map((project) => project.id)).toEqual([scratchProjectId]);
  });

  it("selects, prioritizes, and separates paused supervised threads", () => {
    const envId = EnvironmentId.make("env:local");
    const otherEnvId = EnvironmentId.make("env:remote");
    const botThreadId = ThreadId.make("bot:1");
    const makeShell = (
      id: string,
      overrides: Partial<EnvironmentThreadShell> & {
        sourceStatus?: EnvironmentThreadShell["source"]["status"];
      } = {},
    ): EnvironmentThreadShell =>
      ({
        environmentId: envId,
        id: ThreadId.make(id),
        projectId: ProjectId.make("proj:1"),
        title: id,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        handoff: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        latestRun: null,
        runtime: null,
        pullRequests: [],
        updatedAt: "2026-08-07T10:00:00Z",
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        source: { status: overrides.sourceStatus ?? "idle" },
        ...overrides,
      }) as unknown as EnvironmentThreadShell;

    const threads = [
      makeShell("bot:1"),
      makeShell("idle-older", { updatedAt: "2026-08-07T09:00:00Z" }),
      makeShell("idle-newer", { updatedAt: "2026-08-07T11:00:00Z" }),
      makeShell("failed-thread", { sourceStatus: "failed", updatedAt: "2026-08-07T08:00:00Z" }),
      makeShell("working-thread", {
        latestRun: { status: "running" } as EnvironmentThreadShell["latestRun"],
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
        updatedAt: "2026-08-07T07:00:00Z",
      }),
      makeShell("attention-thread", {
        hasPendingUserInput: true,
        updatedAt: "2026-08-07T06:00:00Z",
      }),
      makeShell("paused-thread", { updatedAt: "2026-08-07T12:00:00Z" }),
      makeShell("archived-thread", { archivedAt: "2026-08-07T12:00:00Z" }),
      makeShell("subagent-thread", {
        lineage: {
          rootThreadId: botThreadId,
          parentThreadId: botThreadId,
          relationshipToParent: "subagent",
          sideChat: false,
        },
      }),
      makeShell("other-env-thread", { environmentId: otherEnvId }),
    ];

    const globalView = selectBotSupervisedThreads({
      environmentId: envId,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
        botExcludedThreadIds: [ThreadId.make("paused-thread")],
        botWatchedThreadIds: [],
      },
      threads,
    });
    expect(globalView.supervised.map((thread) => thread.id)).toEqual([
      "attention-thread",
      "working-thread",
      "failed-thread",
      "idle-newer",
      "idle-older",
    ]);
    expect(globalView.paused.map((thread) => thread.id)).toEqual(["paused-thread"]);

    const optInView = selectBotSupervisedThreads({
      environmentId: envId,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: false,
        botExcludedThreadIds: [ThreadId.make("paused-thread")],
        botWatchedThreadIds: [ThreadId.make("idle-older")],
      },
      threads,
    });
    expect(optInView.supervised.map((thread) => thread.id)).toEqual(["idle-older"]);
    expect(optInView.paused.map((thread) => thread.id)).toEqual(["paused-thread"]);
  });

  it("excludes settled, leftover bot:, and nested supervised threads", () => {
    const envId = EnvironmentId.make("env:local");
    const botThreadId = ThreadId.make("thread:bot:stored");
    const makeShell = (
      id: string,
      overrides: Partial<EnvironmentThreadShell> = {},
    ): EnvironmentThreadShell =>
      ({
        environmentId: envId,
        id: ThreadId.make(id),
        projectId: ProjectId.make("proj:1"),
        title: id,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        handoff: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        latestRun: null,
        runtime: null,
        pullRequests: [],
        updatedAt: "2026-08-07T10:00:00Z",
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        source: { status: "idle" },
        ...overrides,
      }) as unknown as EnvironmentThreadShell;

    const settledOverrideThread = makeShell("settled-override", {
      settledOverride: "settled",
    });
    const settledAtThread = makeShell("settled-at", {
      settledAt: "2026-08-07T09:00:00Z",
    });
    const legacyBotThread = makeShell("bot:legacy");
    const nestedThread = makeShell("nested-delegated", {
      lineage: {
        rootThreadId: ThreadId.make("parent-thread"),
        parentThreadId: ThreadId.make("parent-thread"),
        relationshipToParent: null,
        sideChat: false,
      },
    });
    const supervisedThread = makeShell("supervised-thread");

    const view = selectBotSupervisedThreads({
      environmentId: envId,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: true,
        botExcludedThreadIds: [],
        botWatchedThreadIds: [],
      },
      threads: [
        // The stored Bot thread is not a `bot:` id, but its namespace sibling still is Bot itself.
        makeShell(botThreadId),
        settledOverrideThread,
        settledAtThread,
        legacyBotThread,
        nestedThread,
        supervisedThread,
      ],
      delegatedUnderParent: new Set([
        `env:local\u0000${ThreadId.make("nested-delegated")}`,
        `env:local\u0000${botThreadId}`,
      ]),
    });

    expect(view.supervised.map((thread) => thread.id)).toEqual(["supervised-thread"]);
    expect(view.paused).toEqual([]);
  });

  it("excludes departed handoff source copies even when the continuation is elsewhere", () => {
    const envId = EnvironmentId.make("env:local");
    const otherEnvId = EnvironmentId.make("env:remote");
    const botThreadId = ThreadId.make("bot:1");
    const makeShell = (
      id: string,
      overrides: Partial<EnvironmentThreadShell> = {},
    ): EnvironmentThreadShell =>
      ({
        environmentId: envId,
        id: ThreadId.make(id),
        projectId: ProjectId.make("proj:1"),
        title: id,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        handoff: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        latestRun: null,
        runtime: null,
        pullRequests: [],
        updatedAt: "2026-08-07T10:00:00Z",
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        source: { status: "idle" },
        ...overrides,
      }) as unknown as EnvironmentThreadShell;

    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      botEnabled: true,
      botThreadId,
      botGlobalSupervision: true,
      botExcludedThreadIds: [],
      botWatchedThreadIds: [],
    };
    // A source copy that moved to another machine stays read-only; the conversation continues
    // under the target environment's thread instead.
    const departedSource = makeShell("moved-source", {
      handoff: {
        state: "departed",
        handoffId: "handoff:1",
        environmentId: otherEnvId,
        label: "Remote",
        threadId: ThreadId.make("moved-continuation"),
      },
    });
    const ordinaryThread = makeShell("ordinary-thread");

    const withContinuation = selectBotSupervisedThreads({
      environmentId: envId,
      settings,
      threads: [
        makeShell(botThreadId),
        departedSource,
        ordinaryThread,
        // The continuation lives in the target environment and is online there.
        makeShell("moved-continuation", { environmentId: otherEnvId }),
      ],
    });
    expect(withContinuation.supervised.map((thread) => thread.id)).toEqual(["ordinary-thread"]);
    expect(withContinuation.paused).toEqual([]);

    const withoutContinuation = selectBotSupervisedThreads({
      environmentId: envId,
      settings,
      threads: [makeShell(botThreadId), departedSource, ordinaryThread],
    });
    // The target environment being offline must not resurrect the local read-only source copy.
    expect(withoutContinuation.supervised.map((thread) => thread.id)).toEqual(["ordinary-thread"]);
    expect(withoutContinuation.paused).toEqual([]);
  });

  it("keeps an explicitly active thread that still carries a settled timestamp", () => {
    const envId = EnvironmentId.make("env:local");
    const thread = {
      environmentId: envId,
      id: ThreadId.make("pinned-active"),
      projectId: ProjectId.make("proj:1"),
      title: "pinned-active",
      archivedAt: null,
      settledOverride: "active" as const,
      settledAt: "2026-08-07T09:00:00Z",
      handoff: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      latestRun: null,
      runtime: null,
      pullRequests: [],
      updatedAt: "2026-08-07T10:00:00Z",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        sideChat: false,
      },
      source: { status: "idle" },
    } as unknown as EnvironmentThreadShell;

    const view = selectBotSupervisedThreads({
      environmentId: envId,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId: null,
        botGlobalSupervision: true,
        botExcludedThreadIds: [],
        botWatchedThreadIds: [],
      },
      threads: [thread],
    });

    expect(view.supervised.map((entry) => entry.id)).toEqual(["pinned-active"]);
  });

  it("middle-truncates long branch names in new-thread-on-branch labels and translates popout actions", () => {
    const zh = translateUi.bind(null, "zh-CN");
    const longBranchItems = buildThreadActionMenuItems(
      {
        ...baseState,
        branch: "lg/research-post-feasibility-deploy",
        canPopout: true,
        isPoppedOut: false,
      },
      zh,
    );
    expect(longBranchItems.find((item) => item.id === "new-thread-on-branch")?.label).toBe(
      "在 lg/research-post…deploy 上新建会话",
    );
    expect(longBranchItems.find((item) => item.id === "popout")?.label).toBe("弹出到独立窗口");

    const shortBranchItems = buildThreadActionMenuItems(
      {
        ...baseState,
        branch: "feature/ui-polish",
        canPopout: true,
        isPoppedOut: true,
      },
      zh,
    );
    expect(shortBranchItems.find((item) => item.id === "new-thread-on-branch")?.label).toBe(
      "在 feature/ui-polish 上新建会话",
    );
    expect(shortBranchItems.find((item) => item.id === "popout")?.label).toBe("返回主窗口");
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("keeps every sidebar thread menu entry text-only, including Bot supervision actions", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      confirmsDelete: false,
      botSupervision: { isSupervised: true, botName: "哈基米", canManage: true },
    });
    const icons = items.flatMap((item) => [
      ...(item.icon === undefined ? [] : [item.icon]),
      ...(item.children ?? []).flatMap((child) => (child.icon === undefined ? [] : [child.icon])),
    ]);
    expect(items.some((item) => item.id === "bot:pause")).toBe(true);
    expect(icons).toEqual([]);
  });

  it("translates all sidebar thread menu actions in zh-CN", () => {
    const zh = translateUi.bind(null, "zh-CN");
    const items = buildSidebarThreadMenuItems(
      {
        ...baseState,
        grouped: true,
        branch: "main",
        canPopout: true,
        canShareWithGuest: true,
        canContinueElsewhere: true,
        canMoveWorkspace: true,
        confirmsDelete: true,
      },
      zh,
    );
    const labelOf = (id: string) => {
      for (const item of items) {
        if (item.id === id) return item.label;
        const child = item.children?.find((entry) => entry.id === id);
        if (child) return child.label;
      }
      return undefined;
    };
    expect(labelOf("rename")).toBe("重命名…");
    expect(labelOf("hand-off")).toBe("交接");
    expect(labelOf("delete")).toBe("删除…");
    expect(labelOf("group")).toBe("移至分组…");
    expect(labelOf("ungroup")).toBe("从分组中移除");
    expect(labelOf("share-guest")).toBe("分享给访客…");
  });

  it("places merge-and-settle right below Settle and flips to cancel when armed", () => {
    const zh = translateUi.bind(null, "zh-CN");
    const available = buildSidebarThreadMenuItems(
      {
        ...baseState,
        confirmsDelete: false,
        autoMergeSettle: {
          state: {
            mode: "available",
            targets: [
              {
                url: "https://github.com/acme/web/pull/42",
                number: 42,
                repository: "acme/web",
                title: "Fix menu",
              },
            ],
          },
          canArm: true,
          canCancel: true,
        },
      },
      zh,
    );
    const settleIndex = available.findIndex((item) => item.id === "settle");
    expect(available[settleIndex + 1]).toMatchObject({
      id: "auto-merge-settle",
      label: "CI 通过后合并并结束",
      disabled: false,
    });
    expect(available[settleIndex + 1]?.icon).toBeUndefined();

    const armed = buildSidebarThreadMenuItems(
      {
        ...baseState,
        confirmsDelete: false,
        autoMergeSettle: {
          state: {
            mode: "armed",
            link: {
              host: "github.com",
              repository: "acme/web",
              number: 42,
              url: "https://github.com/acme/web/pull/42",
              source: "manual",
              linkedAt: "2026-12-20T00:00:00.000Z",
              snapshot: null,
              stack: null,
              watch: {
                startedAt: "2026-12-20T00:00:00.000Z",
                headSha: "abc123",
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: "2026-12-20T00:00:00.000Z",
                remarkIds: [],
                conflicting: false,
                wakes: 0,
                until: "merged",
                autoMerge: {
                  settleOnMerge: true,
                  armedAt: "2026-12-20T00:00:00.000Z",
                },
              },
            },
          },
          canArm: true,
          canCancel: true,
        },
      },
      zh,
    );
    const armedSettleIndex = armed.findIndex((item) => item.id === "settle");
    expect(armed[armedSettleIndex + 1]).toMatchObject({
      id: "cancel-auto-merge-settle",
      label: "取消自动合并并结束",
      disabled: false,
    });
  });
});
