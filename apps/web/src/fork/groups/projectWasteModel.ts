import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { GroupModelMetric, GroupTokenTotals } from "@t3tools/contracts/usage";

import { mSource, msg } from "gt-react";

import type { Project } from "../../types";
import type {
  GroupThreadViewItem,
  GroupViewItem,
  GroupsDashboardViewModel,
} from "./groupMetricsViewModel";
import {
  classifyModelCompliance,
  matchModelPattern,
  projectPolicyKey,
  resolveProjectPolicy,
  type ModelCompliance,
  type ProjectModelPolicy,
  type ProjectModelPolicyState,
} from "./projectPolicyStore";

export type KanbanLaneId = "attention" | "running" | "idle" | "paused" | "settled";

export type KanbanSortKey =
  | "waste"
  | "wrong_model"
  | "tokens"
  | "spend"
  | "tokens_per_run"
  | "name";

export type WasteReasonCode =
  | "wrong_model"
  | "expensive_model"
  | "low_cache_hit"
  | "high_tokens_per_run"
  | "over_quota"
  | "warn_quota";

export interface WasteFlag {
  readonly code: WasteReasonCode;
  readonly severity: "error" | "warn";
  readonly label: string;
  readonly detail: string;
  readonly model?: string | undefined;
}

export interface ModelUsageWithCompliance extends GroupModelMetric {
  readonly compliance: "ok" | "wrong_model" | "expensive_flag";
  readonly complianceReason: string | null;
  readonly totalTokens: number;
}

export interface KanbanThreadCard {
  readonly key: string;
  readonly environmentId: string | null;
  readonly threadId: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly projectColor: string | null;
  readonly workspaceRoot: string | null;
  readonly groupId: string | null;
  readonly groupLabel: string;
  readonly title: string;
  readonly status: "running" | "waiting" | "paused" | "settled" | "idle";
  readonly lane: KanbanLaneId;
  readonly snoozedUntil: string | null;
  readonly totalTokens: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheHitPercent: number | null;
  readonly completedRunsWindow: number;
  readonly avgTokensPerRun: number;
  readonly windowAgentTimeMs: number;
  readonly apiCostUsd: number;
  readonly subscriptionEstimatedUsd: number;
  readonly totalEstimatedUsd: number;
  readonly models: ReadonlyArray<ModelUsageWithCompliance>;
  readonly wrongModelCount: number;
  readonly wasteFlags: ReadonlyArray<WasteFlag>;
  readonly wasteScore: number;
  readonly shell: EnvironmentThreadShell | null;
}

export interface KanbanProjectCard {
  readonly key: string;
  readonly environmentId: string | null;
  readonly projectId: string | null;
  readonly title: string;
  readonly workspaceRoot: string | null;
  readonly color: string | null;
  readonly groupLabels: ReadonlyArray<string>;
  readonly lane: KanbanLaneId;
  readonly threadCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly pausedCount: number;
  readonly settledCount: number;
  readonly idleCount: number;
  readonly isPaused: boolean;
  readonly tokens: GroupTokenTotals;
  readonly totalTokens: number;
  readonly uncachedTokens: number;
  readonly cacheHitPercent: number | null;
  readonly completedRunsWindow: number;
  readonly avgTokensPerRun: number;
  readonly windowAgentTimeMs: number;
  readonly apiCostUsd: number;
  readonly subscriptionEstimatedUsd: number;
  readonly totalEstimatedUsd: number;
  readonly models: ReadonlyArray<ModelUsageWithCompliance>;
  readonly wrongModelCount: number;
  readonly wrongModelTokens: number;
  readonly wasteFlags: ReadonlyArray<WasteFlag>;
  readonly wasteScore: number;
  readonly earliestPoolResetAt: string | null;
  readonly threads: ReadonlyArray<KanbanThreadCard>;
  readonly quotaGroupKeys: ReadonlyArray<string>;
}

export interface KanbanBoardModel {
  readonly projects: ReadonlyArray<KanbanProjectCard>;
  readonly threads: ReadonlyArray<KanbanThreadCard>;
  readonly projectLanes: Record<KanbanLaneId, ReadonlyArray<KanbanProjectCard>>;
  readonly threadLanes: Record<KanbanLaneId, ReadonlyArray<KanbanThreadCard>>;
  readonly wrongModelProjectCount: number;
  readonly wrongModelThreadCount: number;
  readonly wasteFlaggedProjectCount: number;
  readonly totalUncachedTokens: number;
  readonly overallCacheHitPercent: number | null;
}

const UNASSIGNED_PROJECT_ID = "__unassigned__";
const UNGROUPED_GROUP_KEY = "__ungrouped__";

function emptyTokens(): GroupTokenTotals {
  return { input: 0, cached: 0, output: 0, reasoning: 0 };
}

function addTokens(a: GroupTokenTotals, b: GroupTokenTotals): GroupTokenTotals {
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
  };
}

function sumTokens(t: GroupTokenTotals): number {
  return t.input + t.cached + t.output + t.reasoning;
}

function cacheHitPercentOf(tokens: GroupTokenTotals): number | null {
  const inputTotal = tokens.input + tokens.cached;
  if (inputTotal <= 0) return null;
  return (tokens.cached / inputTotal) * 100;
}

function projectColorOf(project: Project | undefined): string | null {
  const icon = project?.projectIcon;
  if (!icon || icon.kind === "emoji") return null;
  return icon.color;
}

function projectKeyOf(environmentId: string | null, projectId: string | null): string {
  if (!projectId) return UNASSIGNED_PROJECT_ID;
  return projectPolicyKey(environmentId, projectId);
}

function withCompliance(
  metric: GroupModelMetric,
  compliance: ModelCompliance,
): ModelUsageWithCompliance {
  return {
    ...metric,
    compliance: compliance.status,
    complianceReason: compliance.reason,
    totalTokens:
      metric.inputTokens + metric.cachedTokens + metric.outputTokens + metric.reasoningTokens,
  };
}

interface WasteMetricsInput {
  readonly tokens: GroupTokenTotals;
  readonly cacheHitPercent: number | null;
  readonly completedRunsWindow: number;
  readonly avgTokensPerRun: number;
  readonly totalEstimatedUsd: number;
  readonly models: ReadonlyArray<ModelUsageWithCompliance>;
  readonly projectPolicy: ProjectModelPolicy | null;
  readonly state: ProjectModelPolicyState;
  readonly quotaStatus: "ok" | "warn" | "over" | null;
}

function computeWaste(input: WasteMetricsInput): {
  readonly flags: WasteFlag[];
  readonly wasteScore: number;
} {
  const flags: WasteFlag[] = [];
  let wrongModelTokens = 0;

  for (const metric of input.models) {
    if (metric.compliance === "wrong_model") {
      wrongModelTokens += metric.totalTokens;
      flags.push({
        code: "wrong_model",
        severity: "error",
        label: mSource(msg("Wrong model")),
        detail: mSource(
          msg`${{ model: metric.model }}: ${{ reason: metric.complianceReason ?? mSource(msg("Outside expected models")) }}`,
        ),
        model: metric.model,
      });
    } else if (metric.compliance === "expensive_flag") {
      flags.push({
        code: "expensive_model",
        severity: "warn",
        label: mSource(msg("Expensive model")),
        detail: mSource(
          msg`${{ model: metric.model }}: ${{ reason: metric.complianceReason ?? mSource(msg("High-cost model (verify intent)")) }}`,
        ),
        model: metric.model,
      });
    }
  }

  const hasLowCacheHit =
    input.cacheHitPercent !== null &&
    input.tokens.input + input.tokens.cached >= 100_000 &&
    input.cacheHitPercent < input.state.minCacheHitPercent;
  if (hasLowCacheHit) {
    flags.push({
      code: "low_cache_hit",
      severity: "warn",
      label: mSource(msg("Low cache hit")),
      detail: mSource(
        msg`Cache hit ${{ percent: Math.round(input.cacheHitPercent ?? 0) }}% below ${{ threshold: input.state.minCacheHitPercent }}% with ${{ uncached: input.tokens.input }} uncached input tokens`,
      ),
    });
  }

  const tokenRunThreshold =
    input.projectPolicy?.maxTokensPerRun ?? input.state.highTokensPerRunThreshold;
  const hasHighTokensPerRun =
    input.completedRunsWindow >= 1 && input.avgTokensPerRun >= tokenRunThreshold;
  if (hasHighTokensPerRun) {
    flags.push({
      code: "high_tokens_per_run",
      severity: "warn",
      label: mSource(msg("High tokens per run")),
      detail: mSource(
        msg`Average ${{ average: Math.round(input.avgTokensPerRun) }} tokens/run meets or exceeds ${{ threshold: tokenRunThreshold }}`,
      ),
    });
  }

  if (input.quotaStatus === "over") {
    flags.push({
      code: "over_quota",
      severity: "error",
      label: mSource(msg("Over quota")),
      detail: mSource(msg("Group quota limit exceeded")),
    });
  } else if (input.quotaStatus === "warn") {
    flags.push({
      code: "warn_quota",
      severity: "warn",
      label: mSource(msg("Near quota")),
      detail: mSource(msg("Group quota approaching limit")),
    });
  }

  let wasteScore = input.totalEstimatedUsd * 100_000;
  if (input.models.some((m) => m.compliance === "wrong_model")) {
    wasteScore += 10_000_000 + wrongModelTokens;
  }
  if (input.models.some((m) => m.compliance === "expensive_flag")) {
    wasteScore += 2_000_000;
  }
  if (hasLowCacheHit) {
    wasteScore += (100 - (input.cacheHitPercent ?? 0)) * 10_000 + input.tokens.input * 0.25;
  }
  if (hasHighTokensPerRun) {
    wasteScore += input.avgTokensPerRun;
  }

  return { flags: dedupeFlags(flags), wasteScore };
}

function dedupeFlags(flags: ReadonlyArray<WasteFlag>): WasteFlag[] {
  const seen = new Set<string>();
  const result: WasteFlag[] = [];
  for (const flag of flags) {
    const key = `${flag.code}\0${flag.model ?? ""}\0${flag.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(flag);
  }
  return result;
}

function assignThreadLane(
  status: KanbanThreadCard["status"],
  wrongModelCount: number,
  flags: ReadonlyArray<WasteFlag>,
): KanbanLaneId {
  if (status === "paused") return "paused";
  if (status === "settled") return "settled";
  if (
    status === "waiting" ||
    wrongModelCount > 0 ||
    flags.some((flag) => flag.severity === "error")
  ) {
    return "attention";
  }
  if (status === "running") return "running";
  if (flags.length > 0) return "attention";
  return "idle";
}

function assignProjectLane(
  isPaused: boolean,
  threadCount: number,
  settledCount: number,
  waitingCount: number,
  wrongModelCount: number,
  runningCount: number,
  flags: ReadonlyArray<WasteFlag>,
): KanbanLaneId {
  if (isPaused) return "paused";
  if (threadCount > 0 && settledCount === threadCount) return "settled";
  if (waitingCount > 0 || wrongModelCount > 0 || flags.some((flag) => flag.severity === "error")) {
    return "attention";
  }
  if (runningCount > 0) return "running";
  if (flags.length > 0) return "attention";
  return "idle";
}

function quotaStatusOf(group: GroupViewItem | null | undefined): "ok" | "warn" | "over" | null {
  const status = group?.quotaEvaluation?.status;
  if (status === "over" || status === "warn" || status === "ok") return status;
  return null;
}

function matchesQuery(query: string, values: ReadonlyArray<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => value?.toLowerCase().includes(needle) === true);
}

function threadMatchesModelFilter(
  models: ReadonlyArray<ModelUsageWithCompliance>,
  filter: string | null,
): boolean {
  if (!filter || !filter.trim()) return true;
  return models.some((metric) => matchModelPattern(metric.model, filter));
}

export interface BuildKanbanBoardModelInput {
  readonly viewModel: GroupsDashboardViewModel;
  readonly projects: ReadonlyArray<Project>;
  readonly policyState: ProjectModelPolicyState;
  readonly sortBy: KanbanSortKey;
  readonly query?: string;
  readonly onlyFlagged?: boolean;
  readonly modelFilter?: string | null;
}

interface CollectedThread {
  readonly item: GroupThreadViewItem;
  readonly groupId: string | null;
  readonly groupLabel: string;
}

export function buildKanbanBoardModel(input: BuildKanbanBoardModelInput): KanbanBoardModel {
  const { viewModel, policyState, projects } = input;
  const query = input.query ?? "";
  const onlyFlagged = input.onlyFlagged === true;
  const modelFilter = input.modelFilter ?? null;

  const projectByKey = new Map<string, Project>();
  for (const project of projects) {
    projectByKey.set(projectPolicyKey(project.environmentId, project.id), project);
    if (!projectByKey.has(project.id)) projectByKey.set(project.id, project);
  }

  const groupByKey = new Map<string, GroupViewItem>();
  for (const group of viewModel.groups) groupByKey.set(group.key, group);
  if (viewModel.ungrouped) {
    groupByKey.set(UNGROUPED_GROUP_KEY, viewModel.ungrouped);
    groupByKey.set(viewModel.ungrouped.key, viewModel.ungrouped);
  }

  const collected: CollectedThread[] = [];
  const seenThreadKeys = new Set<string>();
  const pushThreads = (item: GroupThreadViewItem, groupId: string | null, groupLabel: string) => {
    if (seenThreadKeys.has(item.key)) return;
    seenThreadKeys.add(item.key);
    collected.push({ item, groupId, groupLabel });
  };
  for (const group of viewModel.groups) {
    for (const thread of group.threads) pushThreads(thread, group.groupId, group.label);
  }
  if (viewModel.ungrouped) {
    for (const thread of viewModel.ungrouped.threads) {
      pushThreads(thread, viewModel.ungrouped.groupId, viewModel.ungrouped.label);
    }
  }

  const threadCards: KanbanThreadCard[] = [];
  for (const { item, groupId, groupLabel } of collected) {
    const environmentId = item.environmentId ?? item.shell?.environmentId ?? null;
    const projectId = item.projectId ?? item.shell?.projectId ?? null;
    const projectKey = projectKeyOf(environmentId, projectId);
    const project =
      (projectId
        ? projectByKey.get(projectPolicyKey(environmentId ?? "", projectId))
        : undefined) ?? (projectId ? projectByKey.get(projectId) : undefined);
    const projectPolicy = projectId
      ? resolveProjectPolicy(policyState, environmentId, projectId)
      : null;

    const models = item.models.map((metric) =>
      withCompliance(
        metric,
        classifyModelCompliance({
          model: metric.model,
          provider: metric.provider,
          projectPolicy,
          state: policyState,
        }),
      ),
    );
    const wrongModelCount = models.filter((metric) => metric.compliance === "wrong_model").length;
    const cacheHitPercent = cacheHitPercentOf(item.tokens);
    const avgTokensPerRun =
      item.completedRunsWindow > 0 ? item.totalTokens / item.completedRunsWindow : 0;
    const quotaGroupKey = groupId ?? UNGROUPED_GROUP_KEY;
    const quotaStatus = quotaStatusOf(groupByKey.get(quotaGroupKey));

    const { flags, wasteScore } = computeWaste({
      tokens: item.tokens,
      cacheHitPercent,
      completedRunsWindow: item.completedRunsWindow,
      avgTokensPerRun,
      totalEstimatedUsd: item.totalEstimatedUsd,
      models,
      projectPolicy,
      state: policyState,
      quotaStatus,
    });

    const lane = assignThreadLane(item.status, wrongModelCount, flags);
    const projectTitle = project?.title ?? projectId ?? "Unassigned project";
    const workspaceRoot = project?.workspaceRoot ?? null;

    if (
      !matchesQuery(query, [
        item.title,
        projectTitle,
        workspaceRoot,
        groupLabel,
        ...models.map((metric) => metric.model),
      ])
    ) {
      continue;
    }
    if (!threadMatchesModelFilter(models, modelFilter)) continue;
    if (onlyFlagged && flags.length === 0) continue;

    threadCards.push({
      key: item.key,
      environmentId,
      threadId: item.threadId,
      projectId: projectId ?? UNASSIGNED_PROJECT_ID,
      projectKey,
      projectTitle,
      projectColor: projectColorOf(project),
      workspaceRoot,
      groupId,
      groupLabel,
      title: item.title,
      status: item.status,
      lane,
      snoozedUntil: item.snoozedUntil,
      totalTokens: item.totalTokens,
      uncachedInputTokens: item.tokens.input,
      cachedInputTokens: item.tokens.cached,
      outputTokens: item.tokens.output,
      reasoningTokens: item.tokens.reasoning,
      cacheHitPercent,
      completedRunsWindow: item.completedRunsWindow,
      avgTokensPerRun,
      windowAgentTimeMs: item.windowAgentTimeMs,
      apiCostUsd: item.apiCostUsd,
      subscriptionEstimatedUsd: item.subscriptionEstimatedUsd,
      totalEstimatedUsd: item.totalEstimatedUsd,
      models,
      wrongModelCount,
      wasteFlags: flags,
      wasteScore,
      shell: item.shell,
    });
  }

  const threadsByProjectKey = new Map<string, KanbanThreadCard[]>();
  for (const thread of threadCards) {
    const list = threadsByProjectKey.get(thread.projectKey);
    if (list) list.push(thread);
    else threadsByProjectKey.set(thread.projectKey, [thread]);
  }

  interface ProjectSeed {
    readonly key: string;
    readonly environmentId: string | null;
    readonly projectId: string | null;
    readonly project: Project | undefined;
  }
  const projectSeeds = new Map<string, ProjectSeed>();
  for (const project of projects) {
    const key = projectPolicyKey(project.environmentId, project.id);
    if (!projectSeeds.has(key)) {
      projectSeeds.set(key, {
        key,
        environmentId: project.environmentId,
        projectId: project.id,
        project,
      });
    }
  }
  for (const thread of threadCards) {
    let seed = projectSeeds.get(thread.projectKey);
    if (!seed) {
      const isUnassigned = thread.projectKey === UNASSIGNED_PROJECT_ID;
      seed = {
        key: thread.projectKey,
        environmentId: thread.environmentId,
        projectId: isUnassigned ? null : thread.projectId,
        project: isUnassigned
          ? undefined
          : (projectByKey.get(thread.projectKey) ?? projectByKey.get(thread.projectId)),
      };
      projectSeeds.set(thread.projectKey, seed);
    }
    // Unassigned threads can carry a null projectId; key remains the shared unassigned bucket.
  }

  const projectCards: KanbanProjectCard[] = [];
  for (const seed of projectSeeds.values()) {
    const threads = threadsByProjectKey.get(seed.key) ?? [];
    const seedPolicy =
      seed.projectId !== null
        ? resolveProjectPolicy(policyState, seed.environmentId, seed.projectId)
        : null;

    const projectTitle = seed.project?.title ?? seed.projectId ?? "Unassigned project";
    const workspaceRoot = seed.project?.workspaceRoot ?? threads[0]?.workspaceRoot ?? null;
    const color = projectColorOf(seed.project) ?? threads[0]?.projectColor ?? null;

    // Skip projects that have no threads unless they themselves match the active filters.
    if (threads.length === 0) {
      if (onlyFlagged) continue;
      if (!matchesQuery(query, [projectTitle, workspaceRoot, seed.projectId])) continue;
      if (modelFilter && modelFilter.trim()) continue;
    }

    let tokens = emptyTokens();
    let windowAgentTimeMs = 0;
    let apiCostUsd = 0;
    let subscriptionEstimatedUsd = 0;
    let completedRunsWindow = 0;
    const groupLabels = new Set<string>();
    const quotaGroupKeys = new Set<string>();
    for (const thread of threads) {
      tokens = addTokens(tokens, {
        input: thread.uncachedInputTokens,
        cached: thread.cachedInputTokens,
        output: thread.outputTokens,
        reasoning: thread.reasoningTokens,
      });
      windowAgentTimeMs += thread.windowAgentTimeMs;
      apiCostUsd += thread.apiCostUsd;
      subscriptionEstimatedUsd += thread.subscriptionEstimatedUsd;
      completedRunsWindow += thread.completedRunsWindow;
      groupLabels.add(thread.groupLabel);
      quotaGroupKeys.add(thread.groupId ?? UNGROUPED_GROUP_KEY);
    }
    // Preserve already-computed compliance from thread models by merging those entries directly.
    const mergedModels = mergeUsageMetrics(threads.flatMap((thread) => [...thread.models]));
    const totalTokens = sumTokens(tokens);
    const cacheHitPercent = cacheHitPercentOf(tokens);
    const avgTokensPerRun = completedRunsWindow > 0 ? totalTokens / completedRunsWindow : 0;
    const totalEstimatedUsd = apiCostUsd + subscriptionEstimatedUsd;
    const wrongModelCount = mergedModels.filter((m) => m.compliance === "wrong_model").length;
    const wrongModelTokens = mergedModels
      .filter((m) => m.compliance === "wrong_model")
      .reduce((sum, m) => sum + m.totalTokens, 0);

    let quotaStatus: "ok" | "warn" | "over" | null = null;
    let earliestPoolResetAt: string | null = null;
    for (const groupKey of quotaGroupKeys) {
      const group = groupByKey.get(groupKey);
      const status = quotaStatusOf(group);
      if (status === "over") quotaStatus = "over";
      else if (status === "warn" && quotaStatus !== "over") quotaStatus = "warn";
      else if (status === "ok" && quotaStatus === null) quotaStatus = "ok";
      const resetAt = group?.earliestPoolResetAt ?? null;
      if (
        resetAt &&
        (earliestPoolResetAt === null || Date.parse(resetAt) < Date.parse(earliestPoolResetAt))
      ) {
        earliestPoolResetAt = resetAt;
      }
    }

    const { flags, wasteScore } = computeWaste({
      tokens,
      cacheHitPercent,
      completedRunsWindow,
      avgTokensPerRun,
      totalEstimatedUsd,
      models: mergedModels,
      projectPolicy: seedPolicy,
      state: policyState,
      quotaStatus,
    });

    let runningCount = 0;
    let waitingCount = 0;
    let pausedCount = 0;
    let settledCount = 0;
    let idleCount = 0;
    for (const thread of threads) {
      if (thread.status === "running") runningCount += 1;
      else if (thread.status === "waiting") waitingCount += 1;
      else if (thread.status === "paused") pausedCount += 1;
      else if (thread.status === "settled") settledCount += 1;
      else idleCount += 1;
    }
    const isPaused = threads.length > 0 && pausedCount === threads.length;
    const lane = assignProjectLane(
      isPaused,
      threads.length,
      settledCount,
      waitingCount,
      wrongModelCount,
      runningCount,
      flags,
    );

    if (onlyFlagged && flags.length === 0) continue;

    projectCards.push({
      key: seed.key,
      environmentId: seed.environmentId,
      projectId: seed.projectId,
      title: projectTitle,
      workspaceRoot,
      color,
      groupLabels: [...groupLabels].sort((a, b) => a.localeCompare(b)),
      lane,
      threadCount: threads.length,
      runningCount,
      waitingCount,
      pausedCount,
      settledCount,
      idleCount,
      isPaused,
      tokens,
      totalTokens,
      uncachedTokens: tokens.input,
      cacheHitPercent,
      completedRunsWindow,
      avgTokensPerRun,
      windowAgentTimeMs,
      apiCostUsd,
      subscriptionEstimatedUsd,
      totalEstimatedUsd,
      models: mergedModels,
      wrongModelCount,
      wrongModelTokens,
      wasteFlags: flags,
      wasteScore,
      earliestPoolResetAt,
      threads: sortKanbanItems(threads, input.sortBy),
      quotaGroupKeys: [...quotaGroupKeys].sort((a, b) => a.localeCompare(b)),
    });
  }

  const sortedProjects = sortKanbanItems(projectCards, input.sortBy);
  const sortedThreads = sortKanbanItems(threadCards, input.sortBy);

  const projectLanes = emptyLanes<KanbanProjectCard>();
  for (const project of sortedProjects) projectLanes[project.lane].push(project);
  const threadLanes = emptyLanes<KanbanThreadCard>();
  for (const thread of sortedThreads) threadLanes[thread.lane].push(thread);

  let totalUncachedTokens = 0;
  let totalCachedTokens = 0;
  for (const thread of sortedThreads) {
    totalUncachedTokens += thread.uncachedInputTokens;
    totalCachedTokens += thread.cachedInputTokens;
  }
  const overallCacheHitPercent =
    totalUncachedTokens + totalCachedTokens > 0
      ? (totalCachedTokens / (totalUncachedTokens + totalCachedTokens)) * 100
      : null;

  return {
    projects: sortedProjects,
    threads: sortedThreads,
    projectLanes,
    threadLanes,
    wrongModelProjectCount: sortedProjects.filter((p) => p.wrongModelCount > 0).length,
    wrongModelThreadCount: sortedThreads.filter((t) => t.wrongModelCount > 0).length,
    wasteFlaggedProjectCount: sortedProjects.filter((p) => p.wasteFlags.length > 0).length,
    totalUncachedTokens,
    overallCacheHitPercent,
  };
}

function emptyLanes<T>(): Record<KanbanLaneId, T[]> {
  return {
    attention: [],
    running: [],
    idle: [],
    paused: [],
    settled: [],
  };
}

function mergeUsageMetrics(
  metrics: ReadonlyArray<ModelUsageWithCompliance>,
): ModelUsageWithCompliance[] {
  const byKey = new Map<string, ModelUsageWithCompliance>();
  for (const metric of metrics) {
    const key = `${metric.provider}\0${metric.instanceId ?? ""}\0${metric.model}\0${metric.poolKey}\0${metric.compliance}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...metric });
      continue;
    }
    byKey.set(key, {
      ...prev,
      inputTokens: prev.inputTokens + metric.inputTokens,
      cachedTokens: prev.cachedTokens + metric.cachedTokens,
      outputTokens: prev.outputTokens + metric.outputTokens,
      reasoningTokens: prev.reasoningTokens + metric.reasoningTokens,
      totalTokens: prev.totalTokens + metric.totalTokens,
      costUsd: prev.costUsd + metric.costUsd,
      runs: prev.runs + metric.runs,
      agentTimeMs: prev.agentTimeMs + metric.agentTimeMs,
    });
  }
  return [...byKey.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}

export function sortKanbanItems<
  T extends {
    wasteScore: number;
    wrongModelCount: number;
    totalTokens: number;
    totalEstimatedUsd: number;
    avgTokensPerRun: number;
    title: string;
  },
>(items: readonly T[], sortBy: KanbanSortKey): T[] {
  const tieBreak = (a: T, b: T): number =>
    b.wasteScore - a.wasteScore || a.title.localeCompare(b.title);
  const copy = [...items];
  switch (sortBy) {
    case "waste":
      return copy.sort((a, b) => b.wasteScore - a.wasteScore || a.title.localeCompare(b.title));
    case "wrong_model":
      return copy.sort((a, b) => b.wrongModelCount - a.wrongModelCount || tieBreak(a, b));
    case "tokens":
      return copy.sort((a, b) => b.totalTokens - a.totalTokens || tieBreak(a, b));
    case "spend":
      return copy.sort((a, b) => b.totalEstimatedUsd - a.totalEstimatedUsd || tieBreak(a, b));
    case "tokens_per_run":
      return copy.sort((a, b) => b.avgTokensPerRun - a.avgTokensPerRun || tieBreak(a, b));
    case "name":
      return copy.sort((a, b) => a.title.localeCompare(b.title));
  }
}
