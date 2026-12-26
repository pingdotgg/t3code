import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  GroupMetricsReport,
  GroupModelMetric,
  GroupThreadMetric,
  GroupTokenTotals,
} from "@t3tools/contracts/usage";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { buildGroupsViewModel } from "./groupMetricsViewModel";
import { DEFAULT_GROUP_QUOTA_STATE } from "./groupQuotaStore";
import {
  classifyModelCompliance,
  DEFAULT_PROJECT_MODEL_POLICY_STATE,
  matchModelPattern,
  upsertProjectModelPolicy,
  updateGlobalModelPolicy,
  type ProjectModelPolicy,
  type ProjectModelPolicyState,
} from "./projectPolicyStore";
import { buildKanbanBoardModel, sortKanbanItems } from "./projectWasteModel";
import type { Project } from "../../types";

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
    modelSelection: { provider: "antigravity", model: "deepseek-v4.1-flash" } as never,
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
    createdAt: "2026-12-20T00:00:00.000Z",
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

function makeProject(id: string, title: string): Project {
  return {
    id: ProjectId.make(id),
    title,
    workspaceRoot: `D:/work/${id}`,
    environmentId: ENV_ID,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as Project;
}

function tokens(input: number, cached: number, output = 0, reasoning = 0): GroupTokenTotals {
  return { input, cached, output, reasoning };
}

function modelMetric(
  model: string,
  provider: string,
  t: GroupTokenTotals,
  runs = 1,
): GroupModelMetric {
  return {
    provider,
    instanceId: null,
    model,
    poolKey: "default",
    inputTokens: t.input,
    cachedTokens: t.cached,
    outputTokens: t.output,
    reasoningTokens: t.reasoning,
    costUsd: 0,
    runs,
    agentTimeMs: 1000,
  };
}

function threadMetric(
  threadId: string,
  projectId: string,
  title: string,
  status: string,
  t: GroupTokenTotals,
  models: GroupModelMetric[],
  runs = 1,
): GroupThreadMetric {
  return {
    threadId,
    projectId,
    title,
    status,
    snoozedUntil: null,
    totalAgentTimeMs: 1000,
    todayAgentTimeMs: 1000,
    windowAgentTimeMs: 1000,
    completedRunsByDay: runs > 0 ? [{ day: "2026-12-23", count: runs }] : [],
    tokens: t,
    apiCostUsd: 0,
    subscriptionShares: [],
    models,
  };
}

interface ThreadSpec {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly tokens: GroupTokenTotals;
  readonly model: string;
  readonly provider?: string;
  readonly runs?: number;
  readonly groupId: string | null;
  readonly shell: Partial<EnvironmentThreadShell>;
}

function buildFixture(specs: readonly ThreadSpec[]) {
  const shells = specs.map((spec) =>
    makeShell({ id: spec.id, projectId: spec.projectId, title: spec.title, ...spec.shell }),
  );
  const threadMetrics = specs.map((spec) =>
    threadMetric(
      spec.id,
      spec.projectId,
      spec.title,
      "idle",
      spec.tokens,
      [modelMetric(spec.model, spec.provider ?? "9router", spec.tokens, spec.runs ?? 1)],
      spec.runs ?? 1,
    ),
  );
  const grouped = new Map<string, GroupThreadMetric[]>();
  const ungrouped: GroupThreadMetric[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const groupId = specs[i]!.groupId;
    const metric = threadMetrics[i]!;
    if (groupId === null) ungrouped.push(metric);
    else {
      const list = grouped.get(groupId) ?? [];
      list.push(metric);
      grouped.set(groupId, list);
    }
  }
  const sumGroupTokens = (list: readonly GroupThreadMetric[]): GroupTokenTotals =>
    list.reduce(
      (acc, thread) => ({
        input: acc.input + thread.tokens.input,
        cached: acc.cached + thread.tokens.cached,
        output: acc.output + thread.tokens.output,
        reasoning: acc.reasoning + thread.tokens.reasoning,
      }),
      tokens(0, 0),
    );
  const groupEntries = [...grouped.entries()].map(([groupId, threads]) => ({
    groupId,
    label: groupId,
    threadCount: threads.length,
    totalAgentTimeMs: threads.length * 1000,
    todayAgentTimeMs: threads.length * 1000,
    windowAgentTimeMs: threads.length * 1000,
    completedRunsByDay: [{ day: "2026-12-23", count: threads.length }],
    tokens: sumGroupTokens(threads),
    apiCostUsd: 0,
    subscriptionShares: [],
    models: [],
    hourlyBurn6h: [],
    threads,
  }));
  const report: GroupMetricsReport = {
    generatedAt: "2026-12-23T12:00:00.000Z",
    windowDays: 7,
    timeZone: "UTC",
    partial: false,
    partialReasons: [],
    pools: [],
    groups: groupEntries,
  };
  const ungroupedMetric = {
    groupId: null,
    label: "Ungrouped",
    threadCount: ungrouped.length,
    totalAgentTimeMs: ungrouped.length * 1000,
    todayAgentTimeMs: ungrouped.length * 1000,
    windowAgentTimeMs: ungrouped.length * 1000,
    completedRunsByDay:
      ungrouped.length > 0 ? [{ day: "2026-12-23", count: ungrouped.length }] : [],
    tokens: sumGroupTokens(ungrouped),
    apiCostUsd: 0,
    subscriptionShares: [],
    models: [],
    hourlyBurn6h: [],
    threads: ungrouped,
  };
  const viewModel = buildGroupsViewModel({
    reports: [
      {
        environmentId: ENV_ID,
        report: {
          ...report,
          groups: ungrouped.length > 0 ? [...groupEntries, ungroupedMetric] : groupEntries,
        },
      },
    ],
    shells,
    allowedProjectKeys: null,
    profile: DEFAULT_GROUP_QUOTA_STATE.profiles[0]!,
    usdToIdrRate: 16_000,
    subscriptionPriceOverrides: {},
    nowMs: NOW_MS,
  });
  return { viewModel, shells };
}

const specs: readonly ThreadSpec[] = [
  {
    id: "t-run",
    projectId: "proj-a",
    title: "Running deepseek",
    tokens: tokens(10_000, 5_000, 1_000, 500),
    model: "deepseek-v4.1-flash",
    groupId: "grp-a",
    shell: { runtime: { status: "running" } as never },
  },
  {
    id: "t-paused-waste",
    projectId: "proj-a",
    title: "Paused high tokens",
    tokens: tokens(160_000, 10_000, 1_000),
    model: "deepseek-v4.1-flash",
    groupId: "grp-a",
    shell: { snoozedUntil: "2026-12-25T00:00:00.000Z" },
  },
  {
    id: "t-settled-waste",
    projectId: "proj-a",
    title: "Settled low cache",
    tokens: tokens(200_000, 10_000, 1_000),
    model: "deepseek-v4.1-flash",
    groupId: "grp-a",
    shell: { settledAt: "2026-12-23T09:00:00.000Z" },
  },
  {
    id: "t-expensive",
    projectId: "proj-b",
    title: "Expensive opus",
    tokens: tokens(5_000, 2_000),
    model: "claude-opus-4",
    provider: "anthropic",
    groupId: "grp-b",
    shell: {},
  },
  {
    id: "t-blocked",
    projectId: "proj-b",
    title: "Blocked gpt",
    tokens: tokens(5_000, 2_000),
    model: "gpt-5",
    provider: "openai",
    groupId: "grp-b",
    shell: {},
  },
  {
    id: "t-waiting",
    projectId: "proj-b",
    title: "Waiting approval",
    tokens: tokens(5_000, 2_000),
    model: "deepseek-v4.1-flash",
    groupId: "grp-b",
    shell: { hasPendingApprovals: true },
  },
  {
    id: "t-clean-idle",
    projectId: "proj-b",
    title: "Clean idle",
    tokens: tokens(5_000, 2_000),
    model: "deepseek-v4.1-flash",
    groupId: "grp-b",
    shell: {},
  },
  {
    id: "t-wrong-allowed",
    projectId: "proj-c",
    title: "Outside allowed",
    tokens: tokens(5_000, 2_000),
    model: "claude-opus-4",
    provider: "anthropic",
    groupId: null,
    shell: {},
  },
  {
    id: "t-ungrouped-ok",
    projectId: "proj-a",
    title: "Ungrouped proj-a",
    tokens: tokens(3_000, 1_500),
    model: "deepseek-v4.1-flash",
    groupId: null,
    shell: {},
  },
];

function policyState(): ProjectModelPolicyState {
  let state = updateGlobalModelPolicy(DEFAULT_PROJECT_MODEL_POLICY_STATE, {
    defaultAllowedModels: [],
    flaggedExpensiveModels: ["claude-opus", "opus-5", "o1", "o3-pro"],
    minCacheHitPercent: 20,
    highTokensPerRunThreshold: 150_000,
  });
  state = upsertProjectModelPolicy(state, "proj-a-policy", null);
  state = upsertProjectModelPolicy(state, `${ENV_ID}:proj-a`, {
    allowedModels: ["deepseek"],
    blockedModels: [],
  });
  state = upsertProjectModelPolicy(state, `${ENV_ID}:proj-b`, {
    allowedModels: [],
    blockedModels: ["gpt-5"],
  });
  state = upsertProjectModelPolicy(state, `${ENV_ID}:proj-c`, {
    allowedModels: ["deepseek"],
    blockedModels: [],
  });
  return state;
}

describe("projectPolicyStore helpers", () => {
  it("matches patterns case-insensitively by exact or substring", () => {
    expect(matchModelPattern("DeepSeek-V4.1-Flash", "deepseek")).toBe(true);
    expect(matchModelPattern("deepseek-v4.1-flash", "deepseek-v4.1-flash")).toBe(true);
    expect(matchModelPattern("gpt-5", "deepseek")).toBe(false);
    expect(matchModelPattern("anything", "   ")).toBe(false);
  });

  it("clamps fractional positive maxTokensPerRun to at least 1", () => {
    const updated = upsertProjectModelPolicy(DEFAULT_PROJECT_MODEL_POLICY_STATE, "env:tiny", {
      allowedModels: [],
      blockedModels: [],
      maxTokensPerRun: 0.4,
    });
    expect(updated.byProjectKey["env:tiny"]?.maxTokensPerRun).toBe(1);
  });

  it("classifies models with precedence", () => {
    let state = updateGlobalModelPolicy(DEFAULT_PROJECT_MODEL_POLICY_STATE, {
      defaultAllowedModels: [],
      flaggedExpensiveModels: ["claude-opus"],
      minCacheHitPercent: 20,
      highTokensPerRunThreshold: 150_000,
    });
    const projectAllowed: ProjectModelPolicy = {
      allowedModels: ["deepseek"],
      blockedModels: ["gpt-5"],
    };
    state = upsertProjectModelPolicy(state, "env:proj", projectAllowed);

    // Explicit project allowed overrides the global expensive flag.
    expect(
      classifyModelCompliance({
        model: "deepseek-v4.1-flash",
        provider: "9router",
        projectPolicy: projectAllowed,
        state,
      }).status,
    ).toBe("ok");
    // Outside project allowed → wrong_model.
    expect(
      classifyModelCompliance({
        model: "claude-opus-4",
        provider: "anthropic",
        projectPolicy: projectAllowed,
        state,
      }),
    ).toEqual({ status: "wrong_model", reason: "Outside project expected models" });
    // Blocked wins even if also expensive.
    expect(
      classifyModelCompliance({
        model: "gpt-5",
        provider: "openai",
        projectPolicy: projectAllowed,
        state,
      }),
    ).toEqual({ status: "wrong_model", reason: "Blocked for project" });
    // Without a per-project allowed list, global expensive flag fires.
    const emptyPolicy: ProjectModelPolicy = { allowedModels: [], blockedModels: [] };
    expect(
      classifyModelCompliance({
        model: "claude-opus-4",
        provider: "anthropic",
        projectPolicy: emptyPolicy,
        state,
      }),
    ).toEqual({ status: "expensive_flag", reason: "High-cost model (verify intent)" });
    // Global default allowed list catches wrong models when no per-project allowed list.
    const globalDefault = updateGlobalModelPolicy(state, { defaultAllowedModels: ["deepseek"] });
    expect(
      classifyModelCompliance({
        model: "claude-opus-4",
        provider: "anthropic",
        projectPolicy: null,
        state: globalDefault,
      }),
    ).toEqual({ status: "wrong_model", reason: "Outside default expected models" });
  });
});

describe("projectWasteModel kanban", () => {
  const { viewModel } = buildFixture(specs);
  const projects = [
    makeProject("proj-a", "Project A"),
    makeProject("proj-b", "Project B"),
    makeProject("proj-c", "Project C"),
  ];
  const state = policyState();
  const board = buildKanbanBoardModel({
    viewModel,
    projects,
    policyState: state,
    sortBy: "waste",
  });

  const threadByKey = new Map(board.threads.map((t) => [t.threadId, t]));
  const projectByKey = new Map(board.projects.map((p) => [p.projectId, p]));

  it("detects wrong models, expensive models, low cache hit, and high tokens per run", () => {
    const expensive = threadByKey.get("t-expensive")!;
    expect(expensive.models[0]!.compliance).toBe("expensive_flag");
    expect(expensive.wasteFlags.map((f) => f.code)).toContain("expensive_model");
    expect(expensive.wrongModelCount).toBe(0);
    expect(expensive.lane).toBe("attention");

    const blocked = threadByKey.get("t-blocked")!;
    expect(blocked.models[0]!.compliance).toBe("wrong_model");
    expect(blocked.models[0]!.complianceReason).toBe("Blocked for project");
    expect(blocked.wrongModelCount).toBe(1);
    expect(blocked.wasteFlags.map((f) => f.code)).toContain("wrong_model");
    expect(blocked.lane).toBe("attention");

    const outsideAllowed = threadByKey.get("t-wrong-allowed")!;
    expect(outsideAllowed.models[0]!.compliance).toBe("wrong_model");
    expect(outsideAllowed.models[0]!.complianceReason).toBe("Outside project expected models");
    expect(outsideAllowed.lane).toBe("attention");

    const settledWaste = threadByKey.get("t-settled-waste")!;
    expect(settledWaste.cacheHitPercent).toBeCloseTo((10_000 / 210_000) * 100);
    expect(settledWaste.wasteFlags.map((f) => f.code)).toContain("low_cache_hit");

    const pausedWaste = threadByKey.get("t-paused-waste")!;
    expect(pausedWaste.avgTokensPerRun).toBe(171_000);
    expect(pausedWaste.wasteFlags.map((f) => f.code)).toContain("high_tokens_per_run");
  });

  it("assigns lanes deterministically with paused and settled staying put", () => {
    expect(threadByKey.get("t-run")!.lane).toBe("running");
    expect(threadByKey.get("t-paused-waste")!.lane).toBe("paused");
    expect(threadByKey.get("t-settled-waste")!.lane).toBe("settled");
    expect(threadByKey.get("t-waiting")!.lane).toBe("attention");
    expect(threadByKey.get("t-clean-idle")!.lane).toBe("idle");
    expect(threadByKey.get("t-ungrouped-ok")!.lane).toBe("idle");

    expect(board.threadLanes.paused.map((t) => t.threadId)).toEqual(["t-paused-waste"]);
    expect(board.threadLanes.settled.map((t) => t.threadId)).toEqual(["t-settled-waste"]);
    expect(board.threadLanes.running.map((t) => t.threadId)).toEqual(["t-run"]);
  });

  it("aggregates grouped and ungrouped threads into project cards", () => {
    const projA = projectByKey.get("proj-a")!;
    expect(projA.threadCount).toBe(4);
    expect(projA.threads.map((t) => t.threadId).sort()).toEqual(
      ["t-paused-waste", "t-run", "t-settled-waste", "t-ungrouped-ok"].sort(),
    );
    expect(projA.totalTokens).toBe(
      10_000 + 5_000 + 1_000 + 500 + 171_000 + 211_000 + 3_000 + 1_500,
    );
    expect(projA.uncachedTokens).toBe(10_000 + 160_000 + 200_000 + 3_000);
    expect(projA.tokens).toEqual({
      input: 373_000,
      cached: 26_500,
      output: 3_000,
      reasoning: 500,
    });
    expect(projA.quotaGroupKeys).toEqual(["__ungrouped__", "grp-a"]);
    // Project A pauses only when every thread is paused; mixed threads do not.
    expect(projA.isPaused).toBe(false);
    expect(projA.groupLabels).toEqual(["grp-a", "Ungrouped"]);

    const projB = projectByKey.get("proj-b")!;
    expect(projB.threadCount).toBe(4);
    expect(projB.wrongModelCount).toBe(1);
    expect(projB.wrongModelTokens).toBe(7_000);
    // proj-b has an allowed-list-empty policy with only blockedModels, so opus is expensive.
    expect(projB.wasteFlags.map((f) => f.code)).toEqual(
      expect.arrayContaining(["wrong_model", "expensive_model"]),
    );
    expect(projB.lane).toBe("attention");

    const projC = projectByKey.get("proj-c")!;
    expect(projC.threadCount).toBe(1);
    // proj-c thread is ungrouped, carrying "__ungrouped__" quota group key.
    expect(projC.quotaGroupKeys).toEqual(["__ungrouped__"]);

    const totalBoardTokens = board.threads.reduce((sum, t) => sum + t.totalTokens, 0);
    const totalProjectTokens = board.projects.reduce((sum, p) => sum + p.totalTokens, 0);
    expect(totalBoardTokens).toBe(
      viewModel.totals.total.tokens.input +
        viewModel.totals.total.tokens.cached +
        viewModel.totals.total.tokens.output +
        viewModel.totals.total.tokens.reasoning,
    );
    expect(totalProjectTokens).toBe(totalBoardTokens);
    expect(board.totalUncachedTokens).toBe(373_000 + 20_000 + 5_000);
    expect(board.wrongModelThreadCount).toBe(2);
    expect(board.wrongModelProjectCount).toBe(2);
  });

  it("sorts across every sort key", () => {
    const base = [
      {
        title: "Beta",
        wasteScore: 100,
        wrongModelCount: 0,
        totalTokens: 1000,
        totalEstimatedUsd: 1,
        avgTokensPerRun: 100,
      },
      {
        title: "Alpha",
        wasteScore: 500,
        wrongModelCount: 2,
        totalTokens: 3000,
        totalEstimatedUsd: 0.5,
        avgTokensPerRun: 300,
      },
      {
        title: "Gamma",
        wasteScore: 300,
        wrongModelCount: 1,
        totalTokens: 2000,
        totalEstimatedUsd: 2,
        avgTokensPerRun: 200,
      },
    ];
    expect(sortKanbanItems(base, "waste").map((x) => x.title)).toEqual(["Alpha", "Gamma", "Beta"]);
    expect(sortKanbanItems(base, "wrong_model").map((x) => x.title)).toEqual([
      "Alpha",
      "Gamma",
      "Beta",
    ]);
    expect(sortKanbanItems(base, "tokens").map((x) => x.title)).toEqual(["Alpha", "Gamma", "Beta"]);
    expect(sortKanbanItems(base, "spend").map((x) => x.title)).toEqual(["Gamma", "Beta", "Alpha"]);
    expect(sortKanbanItems(base, "tokens_per_run").map((x) => x.title)).toEqual([
      "Alpha",
      "Gamma",
      "Beta",
    ]);
    expect(sortKanbanItems(base, "name").map((x) => x.title)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("filters by query, onlyFlagged, and model", () => {
    const flagged = buildKanbanBoardModel({
      viewModel,
      projects,
      policyState: state,
      sortBy: "waste",
      onlyFlagged: true,
    });
    expect(flagged.threads.every((t) => t.wasteFlags.length > 0)).toBe(true);
    expect(flagged.threads.map((t) => t.threadId).sort()).toEqual(
      ["t-paused-waste", "t-settled-waste", "t-expensive", "t-blocked", "t-wrong-allowed"].sort(),
    );
    expect(flagged.projects.every((p) => p.wasteFlags.length > 0)).toBe(true);

    const searched = buildKanbanBoardModel({
      viewModel,
      projects,
      policyState: state,
      sortBy: "name",
      query: "Project C",
    });
    expect(searched.threads.map((t) => t.threadId)).toEqual(["t-wrong-allowed"]);
    expect(searched.projects.map((p) => p.projectId)).toEqual(["proj-c"]);

    const modelFiltered = buildKanbanBoardModel({
      viewModel,
      projects,
      policyState: state,
      sortBy: "waste",
      modelFilter: "deepseek",
    });
    expect(modelFiltered.threads.map((t) => t.threadId).sort()).toEqual(
      [
        "t-run",
        "t-paused-waste",
        "t-settled-waste",
        "t-waiting",
        "t-clean-idle",
        "t-ungrouped-ok",
      ].sort(),
    );
  });

  it("surfaces quota flags from group evaluations", () => {
    const { viewModel: vm } = buildFixture(specs);
    const overGroup = {
      ...vm.groups[0]!,
      quotaEvaluation: {
        kind: "period_tokens" as const,
        status: "over" as const,
        limit: 10,
        usedValue: 15,
        ratio: 1.5,
        percent: 150,
      },
      threadCount: vm.groups[0]!.threads.length,
      threads: vm.groups[0]!.threads,
    };
    const withQuota = buildKanbanBoardModel({
      viewModel: { ...vm, groups: [overGroup, ...vm.groups.slice(1)] },
      projects,
      policyState: state,
      sortBy: "waste",
    });
    const thread = withQuota.threads.find((t) => t.groupId === overGroup.groupId)!;
    expect(thread.wasteFlags.some((f) => f.code === "over_quota" && f.severity === "error")).toBe(
      true,
    );
  });
});
