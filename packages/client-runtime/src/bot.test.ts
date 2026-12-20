import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  WorkItemId,
  type BotSupervisionLaneSummary,
  type BotWatchdogTargetSnapshot,
  type IsoDateTime,
  type ServerSettings,
  type ThreadPullRequestLink,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBotMissionFleet,
  buildBotSupervisionPatch,
  collectBotProjectKeys,
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  createBotSupervisionUpdates,
  filterNonBotProjects,
  formatRecoveryCount,
  isBotStandaloneProject,
  isBotSupervisionEligible,
  isBotSupervisionThreadEligible,
  isBotThread,
  isThreadSupervisedByBot,
  parseLaneContract,
  rankWatchdogTargets,
  resolveBotEnvironmentSwitcherStatus,
  summarizeBotStatus,
  watchdogHealthRank,
  watchdogTone,
  withBotTarget,
  type BotMissionFleetModel,
  type BotSupervisionUpdateResult,
  type BotSupervisionUpdates,
} from "./bot.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const ENV = EnvironmentId.make("env:1");
const OTHER_ENV = EnvironmentId.make("env:2");
const CREATED_AT = "2026-08-20T00:00:00.000Z" as IsoDateTime;
const NOW_MS = Date.parse("2026-12-11T00:00:00.000Z");

function settings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    ...overrides,
  } as unknown as ServerSettings;
}

function serverConfigs(overrides: Partial<ServerSettings> = {}) {
  return new Map([[ENV, { settings: settings(overrides) }]]);
}

function threadShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  return {
    environmentId: ENV,
    id: threadId,
    projectId: ProjectId.make("proj:1"),
    title: id,
    branch: `lg/${id}`,
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    handoff: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: { status: "idle", pendingBackgroundTasks: [] },
    pullRequests: [],
    updatedAt: CREATED_AT,
    runtime: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    pendingSubagentRequest: null,
    interactionMode: "default",
    remoteWorking: false,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function workingShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return threadShell(id, {
    runtime: {
      status: "running",
      activeRunId: "run:1",
      providerInstanceId: "provider:1",
      providerName: null,
      lastError: null,
      updatedAt: CREATED_AT,
    },
    ...overrides,
  } as Partial<EnvironmentThreadShell>);
}

function watchdogTarget(
  overrides: Partial<BotWatchdogTargetSnapshot> = {},
): BotWatchdogTargetSnapshot {
  return {
    threadId: ThreadId.make("thread:1"),
    title: "Thread",
    targetKind: "supervised_thread",
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    maxRecoveryAttempts: 3,
    lastErrorFingerprint: null,
    lastErrorSummary: null,
    nextRetryAt: null,
    mutedUntil: null,
    lastCheckedAt: null,
    lastRecoveredAt: null,
    lanePath: null,
    confirmationReason: null,
    ...overrides,
  } as unknown as BotWatchdogTargetSnapshot;
}

function laneSummary(
  overrides: Partial<BotSupervisionLaneSummary> = {},
): BotSupervisionLaneSummary {
  return {
    targetThreadId: ThreadId.make("thread:1"),
    laneThreadId: ThreadId.make("bot:lane:thread:1"),
    targetTitle: "Thread",
    laneStatus: null,
    laneExists: true,
    bypassedEventCount: NonNegativeInt.make(0),
    escalatedEventCount: NonNegativeInt.make(0),
    lastEventAt: null,
    lastEventSummary: null,
    lanePath: null,
    ...overrides,
  };
}

function workItem(
  overrides: Omit<Partial<WorkItemSummary>, "id"> & {
    readonly id: string;
    readonly sources?: unknown;
  },
): WorkItemSummary {
  return {
    projectId: ProjectId.make("proj:1"),
    title: overrides.id,
    description: "",
    specRevision: 1,
    version: 1,
    status: "in_progress",
    priority: "P2",
    archived: false,
    createdAt: CREATED_AT,
    updatedAt: "2026-12-10T00:00:00.000Z",
    executionCount: 0,
    activeExecutionCount: 0,
    issue: {
      provider: "meituan",
      id: "42",
      url: "https://example.com/42",
      repository: "repo",
    },
    deliverySummary: {
      revision: 1,
      progress: "awaiting_merge",
      mergedPullRequests: 0,
      requiredPullRequests: 1,
      releasedServices: 0,
      changedServices: 1,
      synced: false,
      error: null,
    },
    ...overrides,
    id: WorkItemId.make(overrides.id),
  } as unknown as WorkItemSummary;
}

describe("bot thread and project filtering", () => {
  it("identifies stored and namespaced bot threads and collects their project keys", () => {
    const botId = ThreadId.make("thread:bot");
    const configs = serverConfigs({ botEnabled: false, botThreadId: botId });
    const projectId = ProjectId.make("proj:bot");
    const threads = [
      { environmentId: ENV, id: botId, projectId, archivedAt: null },
      {
        environmentId: ENV,
        id: ThreadId.make("bot:legacy"),
        projectId: ProjectId.make("proj:legacy"),
        archivedAt: null,
      },
      {
        environmentId: ENV,
        id: ThreadId.make("thread:app"),
        projectId: ProjectId.make("proj:app"),
        archivedAt: null,
      },
      { environmentId: ENV, id: botId, projectId, archivedAt: CREATED_AT },
    ];

    expect(isBotThread(threads[0]!, configs)).toBe(true);
    expect(isBotThread(threads[1]!, new Map())).toBe(true);
    expect(isBotThread(threads[2]!, configs)).toBe(false);
    expect(isBotThread(threads[3]!, configs)).toBe(false);
    expect([...collectBotProjectKeys(threads, configs)].toSorted()).toEqual([
      `${ENV}:proj:bot`,
      `${ENV}:proj:legacy`,
    ]);
  });

  it("filters standalone bot projects while respecting the shared scratch container", () => {
    const scratchId = ProjectId.make("proj:scratch");
    const botProjectId = ProjectId.make("proj:bot");
    const appId = ProjectId.make("proj:app");
    const botThread = {
      environmentId: ENV,
      id: ThreadId.make("bot:1"),
      projectId: scratchId,
      archivedAt: null,
    };
    const appThread = {
      environmentId: ENV,
      id: ThreadId.make("thread:app"),
      projectId: appId,
      archivedAt: null,
    };
    const configs = serverConfigs({ botThreadId: botThread.id, botEnabled: true });
    const projects = [
      {
        environmentId: ENV,
        id: scratchId,
        title: "No project",
        workspaceRoot: "/Users/dev/.t3/scratch",
        isScratch: true as const,
      },
      {
        environmentId: ENV,
        id: botProjectId,
        title: "Bot",
        workspaceRoot: "/Users/dev/.t3/bot",
      },
      { environmentId: ENV, id: appId, title: "server", workspaceRoot: "/Users/dev/code/server" },
    ];

    const keys = collectBotProjectKeys([botThread, appThread], configs);
    expect(isBotStandaloneProject(projects[0]!, keys, new Set([`${ENV}:proj:app`]))).toBe(true);
    expect(isBotStandaloneProject(projects[0]!, keys, new Set([`${ENV}:proj:scratch`]))).toBe(
      false,
    );
    expect(isBotStandaloneProject(projects[1]!, new Set(), new Set())).toBe(true);
    expect(isBotStandaloneProject(projects[2]!, keys, new Set())).toBe(false);
    expect(
      filterNonBotProjects(projects, [botThread, appThread], configs).map((p) => p.id),
    ).toEqual([appId]);

    const sharedScratchThread = {
      environmentId: ENV,
      id: ThreadId.make("thread:scratch"),
      projectId: scratchId,
      archivedAt: null,
    };
    expect(
      filterNonBotProjects(projects, [botThread, sharedScratchThread], configs).map((p) => p.id),
    ).toEqual([scratchId, appId]);
  });

  it("keeps the scratch container when an ordinary thread lives in it and hides bot fallback roots", () => {
    const scratchId = ProjectId.make("proj:scratch");
    const botThread = {
      environmentId: ENV,
      id: ThreadId.make("bot:1"),
      projectId: scratchId,
      archivedAt: null,
    };
    const scratchThread = {
      environmentId: ENV,
      id: ThreadId.make("thread:scratch"),
      projectId: scratchId,
      archivedAt: null,
    };
    const configs = serverConfigs({ botEnabled: true, botThreadId: botThread.id });
    expect(
      filterNonBotProjects(
        [
          {
            environmentId: ENV,
            id: scratchId,
            title: "No project",
            workspaceRoot: "/Users/dev/.t3/scratch",
            isScratch: true,
          },
        ],
        [botThread, scratchThread],
        configs,
      ).map((p) => p.id),
    ).toEqual([scratchId]);
    expect(
      filterNonBotProjects(
        [
          {
            environmentId: ENV,
            id: ProjectId.make("proj:renamed"),
            title: "Renamed",
            workspaceRoot: "/Users/dev/repo/.t3/bot",
          },
        ],
        [],
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ),
    ).toEqual([]);
  });
});

describe("bot supervision eligibility and patches", () => {
  it("checks structural eligibility independently of the environment switch", () => {
    const rootId = ThreadId.make("thread:root");
    const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: rootId };
    expect(isBotSupervisionThreadEligible(threadShell("thread:root"))).toBe(true);
    expect(isBotSupervisionThreadEligible(threadShell("bot:lane:1"))).toBe(false);
    expect(
      isBotSupervisionThreadEligible(threadShell("thread:archived", { archivedAt: CREATED_AT })),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        threadShell("thread:subagent", {
          lineage: {
            parentThreadId: rootId,
            relationshipToParent: "subagent",
            rootThreadId: rootId,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        threadShell("thread:side", {
          lineage: { ...lineage, sideChat: true },
        }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        threadShell("thread:handoff", {
          handoff: { state: "departed" } as EnvironmentThreadShell["handoff"],
        }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(threadShell("thread:settled", { settledOverride: "settled" })),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(threadShell("thread:settled-at", { settledAt: CREATED_AT })),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        threadShell("thread:active-override", {
          settledOverride: "active",
          settledAt: CREATED_AT,
        }),
      ),
    ).toBe(true);
  });

  it("requires bot enabled and excludes the bot's own thread", () => {
    const botThread = threadShell("thread:bot");
    const ordinary = threadShell("thread:work");
    expect(
      isBotSupervisionEligible(ordinary, { botEnabled: true, botThreadId: botThread.id }),
    ).toBe(true);
    expect(
      isBotSupervisionEligible(botThread, { botEnabled: true, botThreadId: botThread.id }),
    ).toBe(false);
    expect(isBotSupervisionEligible(ordinary, { botEnabled: false, botThreadId: null })).toBe(
      false,
    );
  });

  it("resolves supervised state from global, watched, and excluded lists", () => {
    const threadId = ThreadId.make("thread:work");
    expect(
      isThreadSupervisedByBot(threadId, {
        botGlobalSupervision: true,
        botExcludedThreadIds: [],
        botWatchedThreadIds: [],
      }),
    ).toBe(true);
    expect(
      isThreadSupervisedByBot(threadId, {
        botGlobalSupervision: true,
        botExcludedThreadIds: [threadId],
        botWatchedThreadIds: [],
      }),
    ).toBe(false);
    expect(
      isThreadSupervisedByBot(threadId, {
        botGlobalSupervision: false,
        botExcludedThreadIds: [],
        botWatchedThreadIds: [threadId],
      }),
    ).toBe(true);
    expect(
      isThreadSupervisedByBot(threadId, {
        botGlobalSupervision: false,
        botExcludedThreadIds: [],
        botWatchedThreadIds: [],
      }),
    ).toBe(false);
  });

  it("builds global and non-global pause and resume patches without losing paused threads", () => {
    const threadA = ThreadId.make("thread:a");
    const global = settings({ botGlobalSupervision: true, botWatchedThreadIds: [threadA] });

    const pausedGlobal = buildBotSupervisionPatch(global, threadA, "pause");
    expect(pausedGlobal).toEqual({
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [],
    });
    expect(isThreadSupervisedByBot(threadA, { ...global, ...pausedGlobal })).toBe(false);

    const pausedGlobalAgain = buildBotSupervisionPatch(
      { ...global, ...pausedGlobal },
      threadA,
      "pause",
    );
    expect(pausedGlobalAgain.botExcludedThreadIds).toEqual([threadA]);

    const resumedGlobal = buildBotSupervisionPatch(
      { ...global, ...pausedGlobal },
      threadA,
      "resume",
    );
    expect(resumedGlobal).toEqual({ botExcludedThreadIds: [], botWatchedThreadIds: [] });
    expect(isThreadSupervisedByBot(threadA, { ...global, ...resumedGlobal })).toBe(true);

    const optIn = settings({ botGlobalSupervision: false, botWatchedThreadIds: [threadA] });
    const pausedOptIn = buildBotSupervisionPatch(optIn, threadA, "pause");
    expect(pausedOptIn).toEqual({
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [],
    });
    expect(isThreadSupervisedByBot(threadA, { ...optIn, ...pausedOptIn })).toBe(false);

    const resumedOptIn = buildBotSupervisionPatch({ ...optIn, ...pausedOptIn }, threadA, "resume");
    expect(resumedOptIn).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [threadA],
    });
    expect(isThreadSupervisedByBot(threadA, { ...optIn, ...resumedOptIn })).toBe(true);

    const alreadyWatched = buildBotSupervisionPatch(optIn, threadA, "resume");
    expect(alreadyWatched.botWatchedThreadIds).toEqual([threadA]);
  });

  it("serializes supervision updates per environment and chains the newest settings", async () => {
    const threadA = ThreadId.make("thread:a");
    const threadB = ThreadId.make("thread:b");
    const initial = settings({ botGlobalSupervision: false });
    let resolveFirst!: (value: BotSupervisionUpdateResult) => void;
    const firstResult = new Promise<BotSupervisionUpdateResult>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    const calls: Array<{
      readonly environmentId: EnvironmentId;
      readonly patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">;
    }> = [];
    let reads = 0;
    const updates: BotSupervisionUpdates = createBotSupervisionUpdates({
      readSettings: (environmentId) => {
        reads += 1;
        return environmentId === ENV ? initial : null;
      },
      update: (environmentId, patch) => {
        calls.push({ environmentId, patch });
        if (calls.length === 1) {
          resolveFirstStarted();
          return firstResult;
        }
        return Promise.resolve({
          _tag: "Success",
          value: settings({
            botGlobalSupervision: false,
            botExcludedThreadIds: patch.botExcludedThreadIds,
            botWatchedThreadIds: patch.botWatchedThreadIds,
          }),
        } as unknown as BotSupervisionUpdateResult);
      },
    });

    const first = updates.update(ENV, threadA, "pause");
    expect(updates.isInFlight(ENV, threadA)).toBe(true);
    expect(await updates.update(ENV, threadA, "pause")).toBeNull();
    const second = updates.update(ENV, threadB, "pause");
    await firstStarted;
    expect(calls).toHaveLength(1);

    resolveFirst({
      _tag: "Success",
      value: settings({
        botGlobalSupervision: false,
        botExcludedThreadIds: [threadA],
      }),
    } as unknown as BotSupervisionUpdateResult);
    await Promise.all([first, second]);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.patch).toEqual({
      botExcludedThreadIds: [threadA],
      botWatchedThreadIds: [],
    });
    expect(calls[1]?.patch).toEqual({
      botExcludedThreadIds: [threadA, threadB],
      botWatchedThreadIds: [],
    });
    expect(updates.isInFlight(ENV, threadA)).toBe(false);
    expect(updates.isInFlight(ENV, threadB)).toBe(false);
    expect(reads).toBe(1);

    await updates.update(ENV, threadA, "resume");
    expect(reads).toBe(2);
  });
});

describe("bot status summary", () => {
  it("summarizes the bot thread and supervised threads with authoritative eligibility", () => {
    const botId = ThreadId.make("thread:bot");
    const pendingId = ThreadId.make("thread:pending");
    const workingId = ThreadId.make("thread:working");
    const excludedId = ThreadId.make("thread:excluded");
    const watchedId = ThreadId.make("thread:watched");
    const threads = [
      threadShell("thread:bot", {
        id: botId,
        hasPendingApprovals: true,
      }),
      threadShell("thread:pending", {
        id: pendingId,
        hasPendingUserInput: true,
      }),
      workingShell("thread:working", { id: workingId }),
      threadShell("thread:excluded", { id: excludedId }),
      threadShell("thread:watched", { id: watchedId }),
      threadShell("thread:archived", { archivedAt: CREATED_AT }),
      workingShell("thread:other-env", { environmentId: OTHER_ENV }),
    ];
    const status = summarizeBotStatus({
      environmentId: ENV,
      settings: settings({
        botThreadId: botId,
        botGlobalSupervision: false,
        botExcludedThreadIds: [excludedId],
        botWatchedThreadIds: [pendingId, workingId, excludedId, watchedId],
      }),
      threads,
    });

    expect(status.botThread?.id).toBe(botId);
    expect(status.botNeedsInput).toBe(true);
    expect(status.botWorking).toBe(false);
    expect(status.pendingSupervisedCount).toBe(1);
    expect(status.workingSupervisedCount).toBe(1);
  });

  it("ignores supervised counts when bot is disabled and tracks the bot thread's work", () => {
    const botId = ThreadId.make("thread:bot");
    const disabled = summarizeBotStatus({
      environmentId: ENV,
      settings: settings({
        botEnabled: false,
        botThreadId: botId,
        botGlobalSupervision: true,
      }),
      threads: [workingShell("thread:bot", { id: botId }), workingShell("thread:work")],
    });
    expect(disabled.botWorking).toBe(true);
    expect(disabled.pendingSupervisedCount).toBe(0);
    expect(disabled.workingSupervisedCount).toBe(0);

    const enabled = summarizeBotStatus({
      environmentId: ENV,
      settings: settings({ botThreadId: botId, botGlobalSupervision: true }),
      threads: [
        workingShell("thread:bot", { id: botId }),
        workingShell("thread:work"),
        workingShell("bot:lane:thread:work"),
      ],
    });
    expect(enabled.botWorking).toBe(true);
    expect(enabled.workingSupervisedCount).toBe(1);
  });

  it("derives switcher tone and pending count across idle, working, attention, danger, and offline states", () => {
    const botId = ThreadId.make("thread:bot");
    const envSettings = settings({ botThreadId: botId, botGlobalSupervision: true });

    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [workingShell("thread:work")],
        connected: false,
      }),
    ).toEqual({ tone: "idle", pendingCount: 0 });

    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [workingShell("thread:work")],
      }),
    ).toEqual({ tone: "working", pendingCount: 0 });

    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [
          threadShell("thread:bot", { id: botId, hasPendingUserInput: true }),
          threadShell("thread:pending", { hasPendingApprovals: true }),
        ],
      }),
    ).toEqual({ tone: "attention", pendingCount: 2 });

    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [
          threadShell("thread:failed", {
            source: {
              status: "failed",
              pendingBackgroundTasks: [],
            } as unknown as EnvironmentThreadShell["source"],
            hasPendingApprovals: true,
          }),
        ],
      }),
    ).toEqual({ tone: "danger", pendingCount: 1 });

    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [],
        overviewPendingCount: 3,
        overviewHasDanger: false,
      }),
    ).toEqual({ tone: "attention", pendingCount: 3 });

    // A previously failed thread that started a fresh run recovers from danger to working.
    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [
          workingShell("thread:recovered", {
            source: {
              status: "failed",
              activityRunStatus: "running",
              pendingBackgroundTasks: [],
            } as unknown as EnvironmentThreadShell["source"],
          }),
        ],
      }),
    ).toEqual({ tone: "working", pendingCount: 0 });

    // Deleted threads do not keep the switcher in danger, attention, or working.
    expect(
      resolveBotEnvironmentSwitcherStatus({
        environmentId: ENV,
        settings: envSettings,
        threads: [
          threadShell("thread:deleted-failed", {
            deletedAt: CREATED_AT,
            hasPendingApprovals: true,
            source: {
              status: "failed",
              pendingBackgroundTasks: [],
            } as unknown as EnvironmentThreadShell["source"],
          }),
          workingShell("thread:deleted-working", {
            deletedAt: CREATED_AT,
          }),
        ],
      }),
    ).toEqual({ tone: "idle", pendingCount: 0 });
  });
});

describe("lane contract and watchdog helpers", () => {
  it("parses lane contracts and previews their first useful line", () => {
    const summary = parseLaneContract(
      [
        "# Bot Lane: Fix the build",
        "",
        "- Thread ID: t1",
        "- Lane Thread ID: bot:lane:t1",
        "- Branch: feat/build",
        "- Status: running",
        "",
        "## Goal",
        "",
        "Make CI green.",
        "",
        "## User Constraints",
        "",
        "- Do not touch main.",
        "",
        "## Watchdog State",
        "",
        "- Health: healthy",
      ].join("\n"),
    );
    expect(summary).toEqual({
      title: "Fix the build",
      branch: "feat/build",
      goal: "Make CI green.",
      userConstraints: "- Do not touch main.",
      watchdogState: "- Health: healthy",
    });
    expect(parseLaneContract(null)).toEqual({
      title: null,
      branch: null,
      goal: null,
      userConstraints: null,
      watchdogState: null,
    });
    expect(
      parseLaneContract("## Goal\n\n(none)\n\n## User Constraints\n\n- (none)\n"),
    ).toMatchObject({ goal: null, userConstraints: null, branch: null });

    expect(contractLinePreview("\n- Initial prompt: make CI green\nSecond line")).toBe(
      "Initial prompt: make CI green",
    );
    expect(contractLinePreview("* status: running\n")).toBe("status: running");
    expect(contractLinePreview("  \n\nplain sentence")).toBe("plain sentence");
    expect(contractLinePreview("   ")).toBeNull();
    expect(contractLinePreview(null)).toBeNull();
  });

  it("maps tones, ranks targets, counts attention and circuits, and formats recovery", () => {
    expect(watchdogTone("circuit_open")).toBe("danger");
    expect(watchdogTone("stalled")).toBe("danger");
    expect(watchdogTone("degraded")).toBe("attention");
    expect(watchdogTone("awaiting_confirmation")).toBe("attention");
    expect(watchdogTone("muted")).toBe("muted");
    expect(watchdogTone("awaiting_input")).toBe("healthy");
    expect(watchdogTone("healthy")).toBe("healthy");
    expect(watchdogTone(null)).toBe("healthy");
    expect(watchdogHealthRank("circuit_open")).toBeLessThan(watchdogHealthRank("healthy"));
    expect(watchdogHealthRank("awaiting_confirmation")).toBeLessThan(watchdogHealthRank("stalled"));

    const ranked = rankWatchdogTargets([
      watchdogTarget({ title: "Calm", healthStatus: "healthy" }),
      watchdogTarget({ title: "Stalled", healthStatus: "stalled" }),
      watchdogTarget({ title: "Bot", targetKind: "bot_router", healthStatus: "healthy" }),
      watchdogTarget({ title: "Alpha", healthStatus: "healthy" }),
    ]);
    expect(ranked.map((target) => target.title)).toEqual(["Bot", "Stalled", "Alpha", "Calm"]);

    const targets = [
      watchdogTarget({ healthStatus: "circuit_open", circuitState: "open" }),
      watchdogTarget({ healthStatus: "stalled" }),
      watchdogTarget({ healthStatus: "healthy" }),
      watchdogTarget({ healthStatus: "muted" }),
    ];
    expect(countWatchdogAttention(targets)).toBe(2);
    expect(countOpenCircuits(targets)).toBe(1);
    expect(formatRecoveryCount(2, 3)).toBe("2/3");

    const botTarget = watchdogTarget({
      title: "Bot",
      targetKind: "bot_router",
      healthStatus: "stalled",
    });
    const supervised = [watchdogTarget({ healthStatus: "healthy" })];
    const all = withBotTarget(botTarget, supervised);
    expect(all).toHaveLength(2);
    expect(countWatchdogAttention(all)).toBe(1);
    expect(countOpenCircuits(all)).toBe(0);
    expect(withBotTarget(null, supervised)).toBe(supervised);
  });
});

describe("buildBotMissionFleet", () => {
  const projectA = {
    environmentId: ENV,
    id: ProjectId.make("proj:1"),
    title: "Project One",
  };
  const projectB = {
    environmentId: ENV,
    id: ProjectId.make("proj:2"),
    title: "Project Two",
  };

  it("merges supervised threads, lanes, watchdog state, deliveries, paused rows, and todos", () => {
    const dangerId = ThreadId.make("thread:danger");
    const attentionId = ThreadId.make("thread:attention");
    const degradedId = ThreadId.make("thread:degraded");
    const runningWorkId = ThreadId.make("thread:running-work");
    const runningLaneId = ThreadId.make("thread:running-lane");
    const readyId = ThreadId.make("thread:ready");
    const mutedId = ThreadId.make("thread:muted");
    const pausedNewId = ThreadId.make("thread:paused-new");
    const pausedOldId = ThreadId.make("thread:paused-old");
    const botId = ThreadId.make("thread:bot");
    const pullRequests = [
      {
        repository: "org/repo",
        number: 7,
        url: "https://example.com/org/repo/pull/7",
        source: "agent",
        linkedAt: CREATED_AT,
        snapshot: null,
        stack: null,
      },
    ] as unknown as ThreadPullRequestLink[];

    const threads: EnvironmentThreadShell[] = [
      threadShell("thread:danger", {
        id: dangerId,
        title: "Danger work",
        projectId: projectA.id,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      threadShell("thread:attention", {
        id: attentionId,
        title: "Attention work",
        projectId: projectA.id,
        updatedAt: "2026-02-01T00:00:00.000Z",
      }),
      threadShell("thread:degraded", {
        id: degradedId,
        title: "Degraded work",
        projectId: projectA.id,
        updatedAt: "2026-02-02T00:00:00.000Z",
      }),
      workingShell("thread:running-work", {
        id: runningWorkId,
        title: "Running work",
        projectId: projectA.id,
        updatedAt: "2026-03-02T00:00:00.000Z",
      }),
      threadShell("thread:running-lane", {
        id: runningLaneId,
        title: "Running lane",
        projectId: projectB.id,
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
      threadShell("thread:ready", {
        id: readyId,
        title: "Ready work",
        projectId: projectA.id,
        branch: "lg/ready",
        pullRequests,
        updatedAt: "2026-03-03T00:00:00.000Z",
      }),
      threadShell("thread:muted", {
        id: mutedId,
        title: "Muted work",
        projectId: projectA.id,
        updatedAt: "2026-04-01T00:00:00.000Z",
      }),
      threadShell("thread:paused-new", {
        id: pausedNewId,
        title: "Paused new",
        projectId: projectB.id,
        updatedAt: "2026-05-02T00:00:00.000Z",
      }),
      threadShell("thread:paused-old", {
        id: pausedOldId,
        title: "Paused old",
        projectId: projectB.id,
        updatedAt: "2026-05-01T00:00:00.000Z",
      }),
      threadShell("thread:bot", {
        id: botId,
        title: "Bot self",
        projectId: projectA.id,
      }),
      threadShell("thread:settled-paused", {
        settledOverride: "settled",
        title: "Settled",
      }),
      threadShell("thread:other-env", {
        environmentId: OTHER_ENV,
        title: "Other env",
      }),
    ];

    const lanes = [
      laneSummary({
        targetThreadId: attentionId,
        targetTitle: "Attention work",
        laneThreadId: ThreadId.make("bot:lane:thread:attention"),
        lastEventSummary: "Escalated",
        lastEventAt: CREATED_AT,
      }),
      laneSummary({
        targetThreadId: runningLaneId,
        targetTitle: "Running lane",
        laneThreadId: ThreadId.make("bot:lane:thread:running-lane"),
        targetStatus: "running",
        laneStatus: "running",
        laneExists: true,
        lastEventSummary: "Applied patch",
        lastEventAt: "2026-03-01T01:00:00.000Z",
      }),
    ];

    const watchdogTargets = [
      watchdogTarget({
        threadId: dangerId,
        title: "Danger work",
        healthStatus: "circuit_open",
        circuitState: "open",
        lastErrorSummary: "Loop detected",
        confirmationReason: "Confirm",
        tier2Summary: "Tier 2",
      }),
      watchdogTarget({
        threadId: attentionId,
        title: "Attention work",
        healthStatus: "awaiting_confirmation",
        confirmationReason: "Confirm restart",
        tier2Summary: "Tier 2 stale",
      }),
      watchdogTarget({
        threadId: degradedId,
        title: "Degraded work",
        healthStatus: "degraded",
        tier2Summary: "Tier 2 says stuck",
      }),
      watchdogTarget({
        threadId: runningWorkId,
        title: "Running work",
        healthStatus: "healthy",
      }),
      watchdogTarget({
        threadId: mutedId,
        title: "Muted work",
        healthStatus: "muted",
        tier2Summary: "Tier 2 stale",
      }),
      watchdogTarget({
        threadId: ThreadId.make("thread:unmatched"),
        title: "Unmatched",
        healthStatus: "circuit_open",
        circuitState: "open",
      }),
    ];

    const linkedItem = workItem({
      id: "wi:linked",
      sources: [{ threadId: readyId, title: "Ready work" }],
    });
    const pausedItem = workItem({
      id: "wi:unlinked-paused",
      sources: [{ threadId: pausedNewId, title: "Paused new" }],
    });
    const noSourcesItem = workItem({
      id: "wi:unlinked-none",
      updatedAt: "2026-12-10T04:00:00.000Z",
    });
    const todoItem = {
      ...workItem({ id: "wi:todo", status: "todo" }),
      issue: undefined,
      deliverySummary: undefined,
    } as unknown as WorkItemSummary;

    const model: BotMissionFleetModel = buildBotMissionFleet({
      environmentId: ENV,
      settings: settings({
        botEnabled: true,
        botThreadId: botId,
        botGlobalSupervision: false,
        botWatchedThreadIds: [
          dangerId,
          attentionId,
          degradedId,
          runningWorkId,
          runningLaneId,
          readyId,
          mutedId,
          pausedNewId,
          pausedOldId,
        ],
        botExcludedThreadIds: [pausedNewId, pausedOldId],
      }),
      threads,
      projects: [
        projectA,
        projectB,
        {
          environmentId: OTHER_ENV,
          id: ProjectId.make("proj:1"),
          title: "Other env project",
        },
      ],
      lanes,
      watchdogTargets,
      workItems: [linkedItem, pausedItem, noSourcesItem, todoItem],
      nowMs: NOW_MS,
    });

    expect(model.activeRows.map((row) => row.threadId)).toEqual([
      dangerId,
      degradedId,
      attentionId,
      runningWorkId,
      runningLaneId,
      readyId,
      mutedId,
    ]);

    const danger = model.activeRows[0]!;
    expect(danger).toMatchObject({
      threadId: dangerId,
      title: "Danger work",
      projectId: projectA.id,
      projectTitle: "Project One",
      status: "danger",
      circuitOpen: true,
      muted: false,
      faultSummary: "Loop detected",
      canExpand: true,
      delivery: null,
      lane: null,
      laneExists: false,
      lastEventSummary: null,
      lastEventAt: null,
    });

    const degraded = model.activeRows[1]!;
    expect(degraded).toMatchObject({
      threadId: degradedId,
      status: "attention",
      circuitOpen: false,
      muted: false,
      faultSummary: "Tier 2 says stuck",
      canExpand: true,
    });

    const attention = model.activeRows[2]!;
    expect(attention).toMatchObject({
      threadId: attentionId,
      status: "attention",
      faultSummary: "Confirm restart",
      laneExists: true,
      lastEventSummary: "Escalated",
      lastEventAt: CREATED_AT,
      canExpand: true,
    });
    expect(attention.lane?.targetThreadId).toBe(attentionId);

    const runningWork = model.activeRows[3]!;
    expect(runningWork).toMatchObject({
      threadId: runningWorkId,
      status: "running",
      canExpand: false,
      faultSummary: null,
      projectTitle: "Project One",
    });

    const runningLane = model.activeRows[4]!;
    expect(runningLane).toMatchObject({
      threadId: runningLaneId,
      status: "running",
      projectTitle: "Project Two",
      laneExists: true,
      lastEventSummary: "Applied patch",
      lastEventAt: "2026-03-01T01:00:00.000Z",
      canExpand: true,
    });

    const ready = model.activeRows[5]!;
    expect(ready).toMatchObject({
      threadId: readyId,
      title: "Ready work",
      branch: "lg/ready",
      status: "ready",
      delivery: linkedItem,
      canExpand: false,
    });
    expect(ready.pullRequests).toBe(pullRequests);
    expect(ready.delivery?.id).toBe("wi:linked");

    const muted = model.activeRows[6]!;
    expect(muted).toMatchObject({
      threadId: mutedId,
      status: "muted",
      muted: true,
      faultSummary: null,
      canExpand: true,
    });

    expect(model.pausedRows).toEqual([
      {
        id: pausedNewId,
        title: "Paused new",
        projectId: projectB.id,
        projectTitle: "Project Two",
        projectIsScratch: false,
      },
      {
        id: pausedOldId,
        title: "Paused old",
        projectId: projectB.id,
        projectTitle: "Project Two",
        projectIsScratch: false,
      },
    ]);
    expect(model.unlinkedDeliveries.map((item) => item.id)).toEqual([
      "wi:unlinked-none",
      "wi:unlinked-paused",
    ]);
    expect(model.todos.map((item) => item.id)).toEqual(["wi:todo"]);
    expect(model.summary).toEqual({
      total: 7,
      running: 2,
      attention: 2,
      danger: 1,
      muted: 1,
    });
  });

  it("marks rows in the shared scratch project so surfaces localize its title", () => {
    const scratchId = ProjectId.make("proj:scratch");
    const activeId = ThreadId.make("thread:scratch-active");
    const pausedId = ThreadId.make("thread:scratch-paused");
    const model = buildBotMissionFleet({
      environmentId: ENV,
      settings: settings({
        botEnabled: true,
        botGlobalSupervision: false,
        botWatchedThreadIds: [activeId, pausedId],
        botExcludedThreadIds: [pausedId],
      }),
      threads: [
        threadShell("thread:scratch-active", { id: activeId, projectId: scratchId }),
        threadShell("thread:scratch-paused", { id: pausedId, projectId: scratchId }),
      ],
      projects: [
        {
          environmentId: ENV,
          id: scratchId,
          title: "No project",
          isScratch: true,
        },
      ],
      lanes: [],
      watchdogTargets: [],
      workItems: [],
      nowMs: NOW_MS,
    });

    expect(model.activeRows[0]).toMatchObject({
      threadId: activeId,
      projectTitle: "No project",
      projectIsScratch: true,
    });
    expect(model.pausedRows[0]).toMatchObject({
      id: pausedId,
      projectTitle: "No project",
      projectIsScratch: true,
    });
  });

  it("returns an empty model when no supervised or paused threads exist", () => {
    const model = buildBotMissionFleet({
      environmentId: ENV,
      settings: settings({ botEnabled: false }),
      threads: [threadShell("thread:work")],
      projects: [],
      lanes: [],
      watchdogTargets: [],
      workItems: [],
      nowMs: NOW_MS,
    });
    expect(model).toEqual({
      activeRows: [],
      pausedRows: [],
      unlinkedDeliveries: [],
      todos: [],
      summary: { total: 0, running: 0, attention: 0, danger: 0, muted: 0 },
    });
  });
});
