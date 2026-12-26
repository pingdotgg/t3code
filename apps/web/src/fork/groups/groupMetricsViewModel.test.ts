import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { GroupMetricsReport } from "@t3tools/contracts/usage";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { buildGroupsViewModel, formatBadgeFromState } from "./groupMetricsViewModel";
import {
  DEFAULT_GROUP_QUOTA_STATE,
  createQuotaProfile,
  deleteQuotaProfile,
  selectQuotaProfile,
  upsertGroupQuotaRule,
} from "./groupQuotaStore";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const ENV_ID = EnvironmentId.make("env-local");

function makeShell(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id" | "projectId" | "title"> & {
    id: string;
    projectId: string;
    title: string;
  },
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    providerInstanceId: ProviderInstanceId.make("antigravity-main"),
    modelSelection: { provider: "antigravity", model: "gemini-2.5-pro" } as never,
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(overrides.id),
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-23T10:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    source: {} as EnvironmentThreadShell["source"],
    ...overrides,
    id: ThreadId.make(overrides.id),
    projectId: ProjectId.make(overrides.projectId),
  };
}

function makeReport(): GroupMetricsReport {
  return {
    generatedAt: "2026-12-23T12:00:00.000Z",
    windowDays: 7,
    timeZone: "UTC",
    partial: false,
    partialReasons: [],
    pools: [
      {
        scopeTargetKey: "provider:antigravity-main",
        driver: "antigravity",
        instanceIds: ["antigravity-main"],
        poolKey: "gemini",
        label: "Gemini Weekly",
        usedPercent: 45,
        remainingPercent: 55,
        resetsAt: "2026-12-26T12:00:00.000Z",
        windowDurationMins: 10080,
        monthlyUsd: 20,
        hourlyBurn6h: [
          { bucketStart: "2026-12-23T06:00:00.000Z", percentBurned: 0.6, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T07:00:00.000Z", percentBurned: 0.8, apiCostUsd: 0 },
        ],
        budgetPerHour: 0.76,
        paceMultiplier: 0.92,
        hoursUntilEmpty: 78,
        hoursUntilReset: 72,
      },
      {
        scopeTargetKey: "provider:antigravity-main",
        driver: "antigravity",
        instanceIds: ["antigravity-main"],
        poolKey: "3p",
        label: "Claude/GPT Weekly",
        usedPercent: 82,
        remainingPercent: 18,
        resetsAt: "2026-12-24T12:00:00.000Z",
        windowDurationMins: 10080,
        monthlyUsd: 20,
        hourlyBurn6h: [
          { bucketStart: "2026-12-23T10:00:00.000Z", percentBurned: 1.5, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T11:00:00.000Z", percentBurned: 2.0, apiCostUsd: 0 },
        ],
        budgetPerHour: 0.75,
        paceMultiplier: 2.33,
        hoursUntilEmpty: 10.2,
        hoursUntilReset: 24,
      },
    ],
    groups: [
      {
        groupId: "grp-ui",
        label: "Frontend",
        threadCount: 2,
        totalAgentTimeMs: 42 * 60_000,
        todayAgentTimeMs: 18 * 60_000,
        windowAgentTimeMs: 42 * 60_000,
        completedRunsByDay: [{ day: "2026-12-23", count: 5 }],
        tokens: { input: 120_000, cached: 40_000, output: 18_000, reasoning: 2_000 },
        apiCostUsd: 0.5,
        subscriptionShares: [
          {
            scopeTargetKey: "provider:antigravity-main",
            driver: "antigravity",
            poolKey: "3p",
            label: "Claude/GPT Weekly",
            percentOfPool: 28,
            estimatedUsd: 1.4,
          },
        ],
        models: [
          {
            provider: "antigravity",
            instanceId: "antigravity-main",
            model: "claude-sonnet-4",
            poolKey: "3p",
            inputTokens: 120_000,
            cachedTokens: 40_000,
            outputTokens: 18_000,
            reasoningTokens: 2_000,
            costUsd: 0,
            runs: 5,
            agentTimeMs: 42 * 60_000,
          },
        ],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-1",
            projectId: "proj-web",
            title: "Build Groups dashboard",
            status: "running",
            snoozedUntil: null,
            totalAgentTimeMs: 30 * 60_000,
            todayAgentTimeMs: 18 * 60_000,
            windowAgentTimeMs: 30 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 4 }],
            tokens: { input: 100_000, cached: 30_000, output: 15_000, reasoning: 2_000 },
            apiCostUsd: 0.5,
            subscriptionShares: [
              {
                scopeTargetKey: "provider:antigravity-main",
                driver: "antigravity",
                poolKey: "3p",
                label: "Claude/GPT Weekly",
                percentOfPool: 20,
                estimatedUsd: 1.0,
              },
            ],
            models: [],
          },
          {
            threadId: "t-2",
            projectId: "proj-api",
            title: "Docs cleanup",
            status: "idle",
            snoozedUntil: null,
            totalAgentTimeMs: 12 * 60_000,
            todayAgentTimeMs: 0,
            windowAgentTimeMs: 12 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 1 }],
            tokens: { input: 20_000, cached: 10_000, output: 3_000, reasoning: 0 },
            apiCostUsd: 0,
            subscriptionShares: [],
            models: [],
          },
        ],
      },
      {
        groupId: null,
        label: "Ungrouped",
        threadCount: 1,
        totalAgentTimeMs: 10 * 60_000,
        todayAgentTimeMs: 10 * 60_000,
        windowAgentTimeMs: 10 * 60_000,
        completedRunsByDay: [{ day: "2026-12-23", count: 1 }],
        tokens: { input: 10_000, cached: 0, output: 2_000, reasoning: 0 },
        apiCostUsd: 0.25,
        subscriptionShares: [],
        models: [],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-3",
            projectId: "proj-web",
            title: "Quick check",
            status: "paused",
            snoozedUntil: "2026-12-25T12:00:00.000Z",
            totalAgentTimeMs: 10 * 60_000,
            todayAgentTimeMs: 10 * 60_000,
            windowAgentTimeMs: 10 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 1 }],
            tokens: { input: 10_000, cached: 0, output: 2_000, reasoning: 0 },
            apiCostUsd: 0.25,
            subscriptionShares: [],
            models: [],
          },
        ],
      },
    ],
  };
}

describe("groupQuotaStore", () => {
  it("creates, switches, updates rules, and deletes quota profiles safely", () => {
    const created = createQuotaProfile(DEFAULT_GROUP_QUOTA_STATE, "Sprint", true);
    expect(created).not.toBeNull();
    let state = created!.state;
    expect(state.profiles).toHaveLength(2);
    expect(state.activeProfileId).toBe("sprint");

    state = upsertGroupQuotaRule(state, "grp-ui", {
      kind: "weekly_percent",
      limit: 25,
      warnPercent: 80,
      poolKey: "3p",
      priority: "high",
    });
    expect(state.profiles[1]?.rules["grp-ui"]?.limit).toBe(25);
    expect(state.profiles[0]?.rules["grp-ui"]).toBeUndefined();

    state = selectQuotaProfile(state, "default");
    expect(state.activeProfileId).toBe("default");
    expect(deleteQuotaProfile(state, "default").profiles).toHaveLength(2);
    state = deleteQuotaProfile(state, "sprint");
    expect(state.profiles).toHaveLength(1);
  });
});

describe("buildGroupsViewModel", () => {
  it("keeps dual pools distinct, flags over-budget groups, and reconciles ungrouped totals", () => {
    const withRule = upsertGroupQuotaRule(DEFAULT_GROUP_QUOTA_STATE, "grp-ui", {
      kind: "weekly_percent",
      limit: 25,
      warnPercent: 80,
      poolKey: "3p",
      priority: "high",
    });
    const vm = buildGroupsViewModel({
      reports: [{ environmentId: ENV_ID, report: makeReport() }],
      shells: [
        makeShell({
          id: "t-1",
          projectId: "proj-web",
          title: "Build Groups dashboard",
          group: { id: "grp-ui", name: "Frontend" } as never,
        }),
        makeShell({
          id: "t-2",
          projectId: "proj-api",
          title: "Docs cleanup",
          group: { id: "grp-ui", name: "Frontend" } as never,
        }),
        makeShell({
          id: "t-3",
          projectId: "proj-web",
          title: "Quick check",
          snoozedUntil: "2026-12-25T12:00:00.000Z",
        }),
      ],
      allowedProjectKeys: null,
      profile: withRule.profiles[0]!,
      usdToIdrRate: 16_000,
      subscriptionPriceOverrides: {},
      nowMs: NOW_MS,
    });

    expect(vm.pools).toHaveLength(2);
    expect(vm.tightestPool?.poolKey).toBe("3p");
    expect(vm.tightestPool?.willExhaustBeforeReset).toBe(true);
    expect(vm.overBudgetCount).toBe(1);
    expect(vm.groups[0]?.badge?.tone).toBe("over");
    expect(vm.ungrouped?.isPaused).toBe(true);
    expect(vm.totals.total.apiCostUsd).toBeCloseTo(0.75);
    expect(vm.totals.total.subscriptionEstimatedUsd).toBeCloseTo(1.4);
    expect(vm.totals.total.threadCount).toBe(3);
  });

  it("scopes groups and threads by active SidebarProfile allowedProjectKeys", () => {
    const vm = buildGroupsViewModel({
      reports: [{ environmentId: ENV_ID, report: makeReport() }],
      shells: [
        makeShell({
          id: "t-1",
          projectId: "proj-web",
          title: "Build Groups dashboard",
          group: { id: "grp-ui", name: "Frontend" } as never,
        }),
        makeShell({
          id: "t-2",
          projectId: "proj-api",
          title: "Docs cleanup",
          group: { id: "grp-ui", name: "Frontend" } as never,
        }),
      ],
      allowedProjectKeys: new Set([`${ENV_ID}:proj-web`]),
      profile: DEFAULT_GROUP_QUOTA_STATE.profiles[0]!,
      usdToIdrRate: 16_000,
      subscriptionPriceOverrides: {},
      nowMs: NOW_MS,
    });

    expect(vm.groups[0]?.threadCount).toBe(1);
    expect(vm.groups[0]?.threads[0]?.threadId).toBe("t-1");
  });

  it("formats paused badge ahead of numeric quota percentage", () => {
    const badge = formatBadgeFromState({
      isPaused: true,
      evaluation: {
        kind: "weekly_percent",
        usedValue: 30,
        limit: 25,
        ratio: 1.2,
        percent: 120,
        status: "over",
      },
    });
    expect(badge?.tone).toBe("paused");
    expect(badge?.label).toBe("Paused");
  });
});
