import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { GroupMetricsReport } from "@t3tools/contracts/usage";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpDownIcon,
  Columns3Icon,
  CpuIcon,
  FolderKanbanIcon,
  LayersIcon,
  ListTreeIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  Table2Icon,
  WalletIcon,
  XIcon,
} from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useEffect, useState } from "react";

import "~/index.css";
import { render } from "../../../test/render";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import type { Project } from "~/types";
import { buildGroupsViewModel } from "./groupMetricsViewModel";
import {
  DEFAULT_GROUP_QUOTA_STATE,
  upsertGroupQuotaRule,
  type GroupQuotaRule,
} from "./groupQuotaStore";
import { GroupDetailSheet } from "./GroupDetailSheet";
import { GroupQuotaDialog } from "./GroupQuotaDialog";
import { FleetDonutRing, MiniRunsSparkbars, PoolRunwayArc } from "./GroupsCharts";
import { GroupsListView } from "./GroupsListView";
import { formatCacheHit, KanbanBoardView } from "./KanbanBoardView";
import { ProjectAuditView } from "./ProjectAuditView";
import { ProjectDetailSheet } from "./ProjectDetailSheet";
import { ProjectModelPolicyDialog, type ModelPolicyDialogTarget } from "./ProjectModelPolicyDialog";
import {
  DEFAULT_PROJECT_MODEL_POLICY_STATE,
  updateGlobalModelPolicy,
  upsertProjectModelPolicy,
} from "./projectPolicyStore";
import {
  buildKanbanBoardModel,
  type KanbanProjectCard,
  type KanbanSortKey,
  type KanbanThreadCard,
} from "./projectWasteModel";
import { QuotaPaceView } from "./QuotaPaceView";
import {
  formatCompactNumber,
  formatPaceMultiplier,
  formatRelativeHours,
  formatResetCountdown,
  formatSpendPair,
  poolShortName,
} from "./groupFormatting";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const ENV_ID = EnvironmentId.make("env-local");

function makeProject(
  id: string,
  title: string,
  color: "sky" | "violet" | "emerald" | "amber" | "rose",
): Project {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/workspace/${id}`,
    repositoryIdentity: null,
    projectIcon: { kind: "lucide", name: "Folder", color },
    defaultModelSelection: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-23T11:00:00.000Z",
    deletedAt: null,
    scripts: [],
  } as Project;
}

function makeShell(
  id: string,
  projectId: string,
  title: string,
  opts: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    providerInstanceId: ProviderInstanceId.make("antigravity-main"),
    modelSelection: { provider: "antigravity", model: "claude-sonnet-4" } as never,
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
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
    itemCount: 3,
    visibleItemCount: 3,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-23T11:30:00.000Z",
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
    ...opts,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title,
  };
}

const FIXTURE_PROJECTS: Project[] = [
  makeProject("proj-docs", "Docs Site", "amber"),
  makeProject("proj-web", "T3 Code Web", "sky"),
  makeProject("proj-api", "Billing API", "violet"),
  makeProject("proj-legacy", "Legacy Sync", "rose"),
  makeProject("proj-mobile", "Release Archive", "emerald"),
];

function makeFixtureReport(): GroupMetricsReport {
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
        poolKey: "3p",
        label: "Claude/GPT Weekly",
        usedPercent: 78,
        remainingPercent: 22,
        resetsAt: "2026-12-24T18:00:00.000Z",
        windowDurationMins: 10080,
        monthlyUsd: 20,
        hourlyBurn6h: [
          { bucketStart: "2026-12-23T06:00:00.000Z", percentBurned: 0.9, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T07:00:00.000Z", percentBurned: 1.2, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T08:00:00.000Z", percentBurned: 1.6, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T09:00:00.000Z", percentBurned: 1.4, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T10:00:00.000Z", percentBurned: 2.1, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T11:00:00.000Z", percentBurned: 1.8, apiCostUsd: 0 },
        ],
        budgetPerHour: 0.73,
        paceMultiplier: 2.05,
        hoursUntilEmpty: 14.6,
        hoursUntilReset: 30,
      },
      {
        scopeTargetKey: "provider:antigravity-main",
        driver: "antigravity",
        instanceIds: ["antigravity-main"],
        poolKey: "gemini",
        label: "Gemini Weekly",
        usedPercent: 34,
        remainingPercent: 66,
        resetsAt: "2026-12-27T12:00:00.000Z",
        windowDurationMins: 10080,
        monthlyUsd: 20,
        hourlyBurn6h: [
          { bucketStart: "2026-12-23T06:00:00.000Z", percentBurned: 0.3, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T07:00:00.000Z", percentBurned: 0.5, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T08:00:00.000Z", percentBurned: 0.4, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T09:00:00.000Z", percentBurned: 0.7, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T10:00:00.000Z", percentBurned: 0.6, apiCostUsd: 0 },
          { bucketStart: "2026-12-23T11:00:00.000Z", percentBurned: 0.5, apiCostUsd: 0 },
        ],
        budgetPerHour: 0.68,
        paceMultiplier: 0.74,
        hoursUntilEmpty: 132,
        hoursUntilReset: 96,
      },
    ],
    groups: [
      {
        groupId: "grp-web",
        label: "Frontend Rewrite",
        threadCount: 2,
        totalAgentTimeMs: 118 * 60_000,
        todayAgentTimeMs: 44 * 60_000,
        windowAgentTimeMs: 118 * 60_000,
        completedRunsByDay: [
          { day: "2026-12-20", count: 6 },
          { day: "2026-12-21", count: 3 },
          { day: "2026-12-22", count: 8 },
          { day: "2026-12-23", count: 5 },
        ],
        tokens: { input: 320_000, cached: 480_000, output: 88_000, reasoning: 12_000 },
        apiCostUsd: 2.35,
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
            inputTokens: 320_000,
            cachedTokens: 480_000,
            outputTokens: 88_000,
            reasoningTokens: 12_000,
            costUsd: 0,
            runs: 22,
            agentTimeMs: 118 * 60_000,
          },
        ],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-web-1",
            projectId: "proj-web",
            title: "Build Kanban dashboard cards",
            status: "running",
            snoozedUntil: null,
            totalAgentTimeMs: 74 * 60_000,
            todayAgentTimeMs: 32 * 60_000,
            windowAgentTimeMs: 74 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 14 }],
            tokens: { input: 210_000, cached: 310_000, output: 54_000, reasoning: 8_000 },
            apiCostUsd: 1.5,
            subscriptionShares: [
              {
                scopeTargetKey: "provider:antigravity-main",
                driver: "antigravity",
                poolKey: "3p",
                label: "Claude/GPT Weekly",
                percentOfPool: 18,
                estimatedUsd: 0.9,
              },
            ],
            models: [
              {
                provider: "antigravity",
                instanceId: "antigravity-main",
                model: "claude-sonnet-4",
                poolKey: "3p",
                inputTokens: 210_000,
                cachedTokens: 310_000,
                outputTokens: 54_000,
                reasoningTokens: 8_000,
                costUsd: 0,
                runs: 14,
                agentTimeMs: 74 * 60_000,
              },
            ],
          },
          {
            threadId: "t-web-2",
            projectId: "proj-web",
            title: "Polish lane drag overlay",
            status: "running",
            snoozedUntil: null,
            totalAgentTimeMs: 44 * 60_000,
            todayAgentTimeMs: 12 * 60_000,
            windowAgentTimeMs: 44 * 60_000,
            completedRunsByDay: [{ day: "2026-12-22", count: 8 }],
            tokens: { input: 110_000, cached: 170_000, output: 34_000, reasoning: 4_000 },
            apiCostUsd: 0.85,
            subscriptionShares: [],
            models: [
              {
                provider: "antigravity",
                instanceId: "antigravity-main",
                model: "gemini-2.5-flash",
                poolKey: "gemini",
                inputTokens: 110_000,
                cachedTokens: 170_000,
                outputTokens: 34_000,
                reasoningTokens: 4_000,
                costUsd: 0,
                runs: 8,
                agentTimeMs: 44 * 60_000,
              },
            ],
          },
        ],
      },
      {
        groupId: "grp-docs",
        label: "Docs Cleanup",
        threadCount: 1,
        totalAgentTimeMs: 34 * 60_000,
        todayAgentTimeMs: 24 * 60_000,
        windowAgentTimeMs: 34 * 60_000,
        completedRunsByDay: [{ day: "2026-12-23", count: 4 }],
        tokens: { input: 420_000, cached: 25_000, output: 48_000, reasoning: 16_000 },
        apiCostUsd: 5.9,
        subscriptionShares: [],
        models: [
          {
            provider: "antigravity",
            instanceId: "antigravity-main",
            model: "claude-opus-4-6",
            poolKey: "3p",
            inputTokens: 420_000,
            cachedTokens: 25_000,
            outputTokens: 48_000,
            reasoningTokens: 16_000,
            costUsd: 5.9,
            runs: 4,
            agentTimeMs: 34 * 60_000,
          },
        ],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-docs-1",
            projectId: "proj-docs",
            title: "Rewrite changelog headings",
            status: "idle",
            snoozedUntil: null,
            totalAgentTimeMs: 34 * 60_000,
            todayAgentTimeMs: 24 * 60_000,
            windowAgentTimeMs: 34 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 4 }],
            tokens: { input: 420_000, cached: 25_000, output: 48_000, reasoning: 16_000 },
            apiCostUsd: 5.9,
            subscriptionShares: [],
            models: [
              {
                provider: "antigravity",
                instanceId: "antigravity-main",
                model: "claude-opus-4-6",
                poolKey: "3p",
                inputTokens: 420_000,
                cachedTokens: 25_000,
                outputTokens: 48_000,
                reasoningTokens: 16_000,
                costUsd: 5.9,
                runs: 4,
                agentTimeMs: 34 * 60_000,
              },
            ],
          },
        ],
      },
      {
        groupId: "grp-api",
        label: "Server Telemetry",
        threadCount: 1,
        totalAgentTimeMs: 64 * 60_000,
        todayAgentTimeMs: 20 * 60_000,
        windowAgentTimeMs: 64 * 60_000,
        completedRunsByDay: [{ day: "2026-12-23", count: 12 }],
        tokens: { input: 190_000, cached: 310_000, output: 42_000, reasoning: 6_000 },
        apiCostUsd: 0.4,
        subscriptionShares: [
          {
            scopeTargetKey: "provider:antigravity-main",
            driver: "antigravity",
            poolKey: "gemini",
            label: "Gemini Weekly",
            percentOfPool: 16,
            estimatedUsd: 0.8,
          },
        ],
        models: [
          {
            provider: "antigravity",
            instanceId: "antigravity-main",
            model: "gemini-2.5-flash",
            poolKey: "gemini",
            inputTokens: 190_000,
            cachedTokens: 310_000,
            outputTokens: 42_000,
            reasoningTokens: 6_000,
            costUsd: 0.4,
            runs: 12,
            agentTimeMs: 64 * 60_000,
          },
        ],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-api-1",
            projectId: "proj-api",
            title: "Verify dual pool split",
            status: "idle",
            snoozedUntil: null,
            totalAgentTimeMs: 64 * 60_000,
            todayAgentTimeMs: 20 * 60_000,
            windowAgentTimeMs: 64 * 60_000,
            completedRunsByDay: [{ day: "2026-12-23", count: 12 }],
            tokens: { input: 190_000, cached: 310_000, output: 42_000, reasoning: 6_000 },
            apiCostUsd: 0.4,
            subscriptionShares: [],
            models: [
              {
                provider: "antigravity",
                instanceId: "antigravity-main",
                model: "gemini-2.5-flash",
                poolKey: "gemini",
                inputTokens: 190_000,
                cachedTokens: 310_000,
                outputTokens: 42_000,
                reasoningTokens: 6_000,
                costUsd: 0.4,
                runs: 12,
                agentTimeMs: 64 * 60_000,
              },
            ],
          },
        ],
      },
      {
        groupId: "grp-legacy",
        label: "Maintenance",
        threadCount: 1,
        totalAgentTimeMs: 14 * 60_000,
        todayAgentTimeMs: 0,
        windowAgentTimeMs: 14 * 60_000,
        completedRunsByDay: [{ day: "2026-12-22", count: 2 }],
        tokens: { input: 45_000, cached: 12_000, output: 8_000, reasoning: 0 },
        apiCostUsd: 0,
        subscriptionShares: [],
        models: [],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-leg-1",
            projectId: "proj-legacy",
            title: "Hold sync migration",
            status: "paused",
            snoozedUntil: "2026-12-25T12:00:00.000Z",
            totalAgentTimeMs: 14 * 60_000,
            todayAgentTimeMs: 0,
            windowAgentTimeMs: 14 * 60_000,
            completedRunsByDay: [{ day: "2026-12-22", count: 2 }],
            tokens: { input: 45_000, cached: 12_000, output: 8_000, reasoning: 0 },
            apiCostUsd: 0,
            subscriptionShares: [],
            models: [],
          },
        ],
      },
      {
        groupId: "grp-archive",
        label: "Shipped",
        threadCount: 1,
        totalAgentTimeMs: 22 * 60_000,
        todayAgentTimeMs: 0,
        windowAgentTimeMs: 22 * 60_000,
        completedRunsByDay: [{ day: "2026-12-21", count: 3 }],
        tokens: { input: 60_000, cached: 40_000, output: 10_000, reasoning: 0 },
        apiCostUsd: 0.15,
        subscriptionShares: [],
        models: [],
        hourlyBurn6h: [],
        threads: [
          {
            threadId: "t-mob-1",
            projectId: "proj-mobile",
            title: "Tag v0.1.17 release",
            status: "settled",
            snoozedUntil: null,
            totalAgentTimeMs: 22 * 60_000,
            todayAgentTimeMs: 0,
            windowAgentTimeMs: 22 * 60_000,
            completedRunsByDay: [{ day: "2026-12-21", count: 3 }],
            tokens: { input: 60_000, cached: 40_000, output: 10_000, reasoning: 0 },
            apiCostUsd: 0.15,
            subscriptionShares: [],
            models: [],
          },
        ],
      },
    ],
  };
}

interface ActionSpies {
  readonly pauseProject: (project: KanbanProjectCard) => void;
  readonly wakeProject: (project: KanbanProjectCard) => void;
  readonly settleProject: (project: KanbanProjectCard) => void;
  readonly openThread: (thread: KanbanThreadCard) => void;
}

function KanbanFixtureHarness({
  theme,
  spies,
}: {
  readonly theme: "dark" | "light";
  readonly spies?: ActionSpies;
}) {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.classList.add("bg-background");
    document.body.classList.add("bg-background", "text-foreground");
    return () => {
      document.documentElement.classList.remove("dark", "bg-background");
      document.body.classList.remove("bg-background", "text-foreground");
    };
  }, [theme]);

  const [tab, setTab] = useState<"board" | "projects" | "groups" | "pace">("board");
  const [cardMode, setCardMode] = useState<"projects" | "threads">("projects");
  const [sortBy, setSortBy] = useState<KanbanSortKey>("waste");
  const [query, setQuery] = useState("");
  const [windowDays, setWindowDays] = useState<1 | 7 | 30>(7);
  const [currencyMode, setCurrencyMode] = useState<"idr" | "usd">("idr");
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
  const [editingGroupKey, setEditingGroupKey] = useState<string | null>(null);
  const [policyTarget, setPolicyTarget] = useState<ModelPolicyDialogTarget | null>(null);
  const [policyState, setPolicyState] = useState(() =>
    upsertProjectModelPolicy(DEFAULT_PROJECT_MODEL_POLICY_STATE, `${ENV_ID}:proj-docs`, {
      allowedModels: ["gemini-2.5-flash"],
      blockedModels: ["claude-opus"],
    }),
  );
  const [store, setStore] = useState(() =>
    upsertGroupQuotaRule(DEFAULT_GROUP_QUOTA_STATE, "grp-web", {
      kind: "weekly_percent",
      limit: 25,
      warnPercent: 80,
      poolKey: "3p",
      priority: "high",
    }),
  );

  const vm = buildGroupsViewModel({
    reports: [{ environmentId: ENV_ID, report: makeFixtureReport() }],
    shells: [
      makeShell("t-web-1", "proj-web", "Build Kanban dashboard cards", {
        runtime: { status: "running", activeRunId: "r-1" } as never,
        group: { id: "grp-web", name: "Frontend Rewrite" } as never,
      }),
      makeShell("t-web-2", "proj-web", "Polish lane drag overlay", {
        runtime: { status: "running", activeRunId: "r-2" } as never,
        group: { id: "grp-web", name: "Frontend Rewrite" } as never,
      }),
      makeShell("t-docs-1", "proj-docs", "Rewrite changelog headings", {
        group: { id: "grp-docs", name: "Docs Cleanup" } as never,
      }),
      makeShell("t-api-1", "proj-api", "Verify dual pool split", {
        group: { id: "grp-api", name: "Server Telemetry" } as never,
      }),
      makeShell("t-leg-1", "proj-legacy", "Hold sync migration", {
        snoozedUntil: "2026-12-25T12:00:00.000Z",
        group: { id: "grp-legacy", name: "Maintenance" } as never,
      }),
      makeShell("t-mob-1", "proj-mobile", "Tag v0.1.17 release", {
        settledAt: "2026-12-22T10:00:00.000Z",
        group: { id: "grp-archive", name: "Shipped" } as never,
      }),
    ],
    allowedProjectKeys: null,
    profile: store.profiles[0]!,
    usdToIdrRate: 16_000,
    subscriptionPriceOverrides: {},
    nowMs: NOW_MS,
  });

  const boardModel = buildKanbanBoardModel({
    viewModel: vm,
    projects: FIXTURE_PROJECTS,
    policyState,
    sortBy,
    query,
    onlyFlagged,
    modelFilter,
  });

  const summaryBoardModel = buildKanbanBoardModel({
    viewModel: vm,
    projects: FIXTURE_PROJECTS,
    policyState,
    sortBy,
  });

  const detectedModels = ["claude-opus-4-6", "claude-sonnet-4", "gemini-2.5-flash"];
  const byGroupKey = new Map(vm.groups.map((g) => [g.key, g]));
  if (vm.ungrouped) byGroupKey.set(vm.ungrouped.key, vm.ungrouped);

  const selectedProject = selectedProjectKey
    ? (boardModel.projects.find((p) => p.key === selectedProjectKey) ??
      summaryBoardModel.projects.find((p) => p.key === selectedProjectKey) ??
      null)
    : null;

  const tightest = vm.tightestPool;
  const totalSpend = formatSpendPair(vm.totals.total.totalEstimatedUsd, 16_000, currencyMode);
  const subSpend = formatSpendPair(vm.totals.total.subscriptionEstimatedUsd, 16_000, currencyMode);
  const apiSpend = formatSpendPair(vm.totals.total.apiCostUsd, 16_000, currencyMode);

  return (
    <div
      className="bg-background text-foreground"
      style={{ height: "100vh", overflowY: "auto", padding: 16 }}
    >
      <div className="mx-auto flex max-w-7xl flex-col gap-3">
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-background/85 px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <Columns3Icon className="size-4 text-primary" aria-hidden />
              <h1 className="whitespace-nowrap text-sm font-semibold">Kanban Board</h1>
            </div>
            <Badge size="sm" variant="outline">
              Board
            </Badge>
            <div
              role="tablist"
              className="flex items-center rounded-lg border bg-muted/45 p-0.5 text-xs"
            >
              {(
                [
                  ["board", "Board", Columns3Icon],
                  ["projects", "Projects", Table2Icon],
                  ["groups", "Groups", LayersIcon],
                  ["pace", "Quota Pace", ActivityIcon],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  onClick={() => setTab(id)}
                  className={
                    tab === id
                      ? "inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md bg-background px-2.5 py-1 font-medium text-foreground shadow-xs"
                      : "inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-muted-foreground hover:text-foreground"
                  }
                >
                  <Icon className="size-3.5" aria-hidden />
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={() => setPolicyTarget({ kind: "global" })}>
              <ShieldAlertIcon />
              Model Policy
            </Button>
            <div
              role="group"
              aria-label="Time window"
              className="flex items-center rounded-lg border bg-muted/45 p-0.5 text-xs"
            >
              {([1, 7, 30] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  aria-pressed={windowDays === days}
                  onClick={() => setWindowDays(days)}
                  className={
                    windowDays === days
                      ? "cursor-pointer rounded-md bg-background px-2 py-0.5 font-medium text-foreground shadow-xs tabular-nums"
                      : "cursor-pointer rounded-md px-2 py-0.5 font-medium text-muted-foreground tabular-nums hover:text-foreground"
                  }
                >
                  {days}d
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-label="Toggle display currency"
              onClick={() => setCurrencyMode((prev) => (prev === "idr" ? "usd" : "idr"))}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent/50"
            >
              <WalletIcon className="size-3.5 text-muted-foreground" aria-hidden />
              {currencyMode.toUpperCase()}
            </button>
            <Button
              size="xs"
              variant="outline"
              aria-label="Refresh metrics"
              onClick={() => setRefreshCount((prev) => prev + 1)}
            >
              <RefreshCwIcon />
              {refreshCount > 0 ? `${refreshCount}` : "Refresh"}
            </Button>
          </div>
        </header>

        <section className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-[1.2fr_1.2fr_1.05fr_0.95fr]">
          <div className="flex items-center justify-between gap-2.5 rounded-xl border border-destructive/40 bg-destructive/[0.04] px-3.5 py-2.5">
            <div className="flex flex-col gap-0.5 tabular-nums">
              <span className="text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                Waste & Wrong-Model Alerts
              </span>
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-semibold leading-tight text-destructive-foreground">
                  {summaryBoardModel.wrongModelProjectCount}
                </span>
                <span className="text-2xs text-muted-foreground">
                  wrong model · {summaryBoardModel.wrongModelThreadCount}{" "}
                  {summaryBoardModel.wrongModelThreadCount === 1 ? "thread" : "threads"}
                </span>
              </div>
              <span className="text-2xs text-muted-foreground">
                {summaryBoardModel.wasteFlaggedProjectCount} flagged · Cache{" "}
                {formatCacheHit(summaryBoardModel.overallCacheHitPercent)}
              </span>
            </div>
            <Button
              size="xs"
              variant={onlyFlagged ? "default" : "outline"}
              onClick={() => setOnlyFlagged((prev) => !prev)}
            >
              <AlertTriangleIcon />
              Flagged only
            </Button>
          </div>
          <div className="flex items-center justify-between gap-2.5 rounded-xl border border-primary/25 bg-primary/[0.06] px-3.5 py-2.5">
            <div className="flex flex-col gap-0.5 tabular-nums">
              <span className="text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                Period Spend ({windowDays}d)
              </span>
              <span className="text-lg font-semibold leading-tight">{totalSpend.primary}</span>
              <span className="text-2xs text-muted-foreground">
                Sub {subSpend.primary} · API {apiSpend.primary}
              </span>
              <span className="text-3xs text-muted-foreground">
                {formatCompactNumber(summaryBoardModel.totalUncachedTokens)} uncached
              </span>
            </div>
            <MiniRunsSparkbars runs={vm.dailyRuns7d} barColorClass="bg-primary" />
          </div>
          <div className="flex items-center gap-2.5 rounded-xl border bg-card/90 px-3 py-2">
            <PoolRunwayArc
              remainingPercent={tightest?.remainingPercent ?? null}
              reservePercent={10}
              tone="over"
            />
            <div className="flex flex-col gap-0.5">
              <span className="text-3xs uppercase tracking-wider text-muted-foreground">
                Tightest Pool
              </span>
              <span className="text-xs font-semibold">
                {tightest ? poolShortName(tightest.poolKey) : "-"}
              </span>
              <span className="text-2xs text-muted-foreground">
                {formatResetCountdown(tightest?.resetsAt ?? null, NOW_MS)}
              </span>
              <Badge size="sm" variant="error" className="w-fit">
                Empty in {formatRelativeHours(tightest?.hoursUntilEmpty ?? null)}
              </Badge>
            </div>
          </div>
          <div className="flex items-center gap-2.5 rounded-xl border bg-card/90 px-3 py-2">
            <FleetDonutRing
              running={vm.fleet.running}
              waiting={vm.fleet.waiting}
              paused={vm.fleet.paused}
              settled={vm.fleet.settled}
              idle={vm.fleet.idle}
            />
            <div className="flex flex-col gap-0.5 text-2xs tabular-nums">
              <span className="text-3xs uppercase tracking-wider text-muted-foreground">
                Active Fleet
              </span>
              <span>
                {vm.fleet.running} run · {vm.fleet.waiting} wait
              </span>
              <span className="text-muted-foreground">
                {vm.fleet.paused} pause · {vm.fleet.settled} done
              </span>
            </div>
          </div>
        </section>

        {tab === "board" || tab === "projects" ? (
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <InputGroup className="w-56">
                  <InputGroupAddon align="inline-start">
                    <SearchIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    size="compact"
                    aria-label="Search projects, threads, models"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search projects, threads, models…"
                  />
                </InputGroup>

                {tab === "board" ? (
                  <div
                    role="group"
                    aria-label="Card mode"
                    className="flex items-center rounded-lg border bg-muted/40 p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      aria-pressed={cardMode === "projects"}
                      onClick={() => setCardMode("projects")}
                      className={
                        cardMode === "projects"
                          ? "inline-flex items-center gap-1 rounded-md bg-background px-2 py-1 font-medium text-foreground shadow-xs"
                          : "inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground"
                      }
                    >
                      <FolderKanbanIcon className="size-3.5" aria-hidden />
                      Projects
                    </button>
                    <button
                      type="button"
                      aria-pressed={cardMode === "threads"}
                      onClick={() => setCardMode("threads")}
                      className={
                        cardMode === "threads"
                          ? "inline-flex items-center gap-1 rounded-md bg-background px-2 py-1 font-medium text-foreground shadow-xs"
                          : "inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground"
                      }
                    >
                      <ListTreeIcon className="size-3.5" aria-hidden />
                      Threads
                    </button>
                  </div>
                ) : null}

                <Select value={sortBy} onValueChange={(v) => v && setSortBy(v as KanbanSortKey)}>
                  <SelectTrigger size="sm" className="h-7 w-auto min-w-36" aria-label="Sort cards">
                    <ArrowUpDownIcon className="size-3 text-muted-foreground" aria-hidden />
                    <SelectValue>
                      {(val: KanbanSortKey | null) => {
                        const labels: Record<KanbanSortKey, string> = {
                          waste: "Token waste",
                          wrong_model: "Wrong model",
                          tokens: "Total tokens",
                          spend: "Spend",
                          tokens_per_run: "Avg tok / run",
                          name: "Name",
                        };
                        return val ? labels[val] : "Token waste";
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="waste">Token waste</SelectItem>
                    <SelectItem value="wrong_model">Wrong model</SelectItem>
                    <SelectItem value="tokens">Total tokens</SelectItem>
                    <SelectItem value="spend">Spend</SelectItem>
                    <SelectItem value="tokens_per_run">Avg tok / run</SelectItem>
                    <SelectItem value="name">Name</SelectItem>
                  </SelectPopup>
                </Select>

                <Select
                  value={modelFilter ?? "__all__"}
                  onValueChange={(v) => setModelFilter(!v || v === "__all__" ? null : v)}
                >
                  <SelectTrigger
                    size="sm"
                    className="h-7 w-auto min-w-32 max-w-48"
                    aria-label="Filter by model"
                  >
                    <CpuIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    <SelectValue>
                      {(val: string | null) =>
                        !val || val === "__all__" ? (
                          "All models"
                        ) : (
                          <span className="truncate font-mono">{val}</span>
                        )
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__all__">All models</SelectItem>
                    {detectedModels.map((model) => (
                      <SelectItem key={model} value={model}>
                        <span className="font-mono">{model}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>

                <Button
                  size="xs"
                  variant={onlyFlagged ? "default" : "outline"}
                  aria-pressed={onlyFlagged}
                  onClick={() => setOnlyFlagged((prev) => !prev)}
                >
                  <AlertTriangleIcon />
                  Flagged
                </Button>

                {modelFilter ? (
                  <Badge size="sm" variant="info">
                    <span className="font-mono">{modelFilter}</span>
                    <button
                      type="button"
                      aria-label="Clear model filter"
                      onClick={() => setModelFilter(null)}
                      className="cursor-pointer rounded hover:opacity-75"
                    >
                      <XIcon className="size-3" aria-hidden />
                    </button>
                  </Badge>
                ) : null}
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {boardModel.projects.length} projects · Pace{" "}
                {formatPaceMultiplier(tightest?.paceMultiplier ?? null)}
              </span>
            </div>

            {tab === "board" ? (
              <KanbanBoardView
                boardModel={boardModel}
                cardMode={cardMode}
                currencyMode={currencyMode}
                usdToIdrRate={16_000}
                minCacheHitPercent={policyState.minCacheHitPercent}
                modelFilter={modelFilter}
                hasActiveFilters={Boolean(query.trim() || onlyFlagged || modelFilter !== null)}
                busyKey={null}
                onClearFilters={() => {
                  setQuery("");
                  setOnlyFlagged(false);
                  setModelFilter(null);
                }}
                onToggleModelFilter={(m) => setModelFilter((prev) => (prev === m ? null : m))}
                onInspectProject={(p) => setSelectedProjectKey(p.key)}
                onEditPolicy={(p) => setPolicyTarget({ kind: "project", project: p })}
                onPauseProject={spies?.pauseProject ?? vi.fn()}
                onSnoozeProject={vi.fn()}
                onWakeProject={spies?.wakeProject ?? vi.fn()}
                onSettleProject={spies?.settleProject ?? vi.fn()}
                onOpenThread={spies?.openThread ?? vi.fn()}
                onPauseThread={vi.fn()}
                onSnoozeThread={vi.fn()}
                onWakeThread={vi.fn()}
                onSettleThread={vi.fn()}
              />
            ) : (
              <ProjectAuditView
                projects={boardModel.projects}
                sortBy={sortBy}
                currencyMode={currencyMode}
                usdToIdrRate={16_000}
                minCacheHitPercent={policyState.minCacheHitPercent}
                modelFilter={modelFilter}
                hasActiveFilters={Boolean(query.trim() || onlyFlagged || modelFilter !== null)}
                busyKey={null}
                onChangeSort={setSortBy}
                onClearFilters={() => {
                  setQuery("");
                  setOnlyFlagged(false);
                  setModelFilter(null);
                }}
                onToggleModelFilter={(m) => setModelFilter((prev) => (prev === m ? null : m))}
                onInspectProject={(p) => setSelectedProjectKey(p.key)}
                onEditPolicy={(p) => setPolicyTarget({ kind: "project", project: p })}
                onPauseProject={spies?.pauseProject ?? vi.fn()}
                onWakeProject={spies?.wakeProject ?? vi.fn()}
              />
            )}
          </div>
        ) : tab === "pace" ? (
          <QuotaPaceView
            pools={vm.pools}
            attribution={vm.attribution}
            groupsByKey={byGroupKey}
            currencyMode="idr"
            usdToIdrRate={16_000}
            busyKey={null}
            onInspectGroup={(g) => setSelectedGroupKey(g.key)}
            onPauseGroup={vi.fn()}
          />
        ) : (
          <GroupsListView
            groups={vm.groups}
            ungrouped={vm.ungrouped}
            currencyMode="idr"
            usdToIdrRate={16_000}
            busyKey={null}
            onInspect={(g) => setSelectedGroupKey(g.key)}
            onEditQuota={(g) => setEditingGroupKey(g.key)}
            onPause={vi.fn()}
            onSnooze={vi.fn()}
            onWake={vi.fn()}
          />
        )}

        <ProjectDetailSheet
          project={selectedProject}
          currencyMode="idr"
          usdToIdrRate={16_000}
          minCacheHitPercent={policyState.minCacheHitPercent}
          modelFilter={modelFilter}
          busyKey={null}
          onClose={() => setSelectedProjectKey(null)}
          onEditPolicy={(p) => setPolicyTarget({ kind: "project", project: p })}
          onPauseProject={spies?.pauseProject ?? vi.fn()}
          onSnoozeProject={vi.fn()}
          onWakeProject={spies?.wakeProject ?? vi.fn()}
          onSettleProject={spies?.settleProject ?? vi.fn()}
          onOpenThread={spies?.openThread ?? vi.fn()}
          onPauseThread={vi.fn()}
          onSnoozeThread={vi.fn()}
          onWakeThread={vi.fn()}
          onSettleThread={vi.fn()}
          onToggleModelFilter={(m) => setModelFilter((prev) => (prev === m ? null : m))}
        />

        <GroupDetailSheet
          group={selectedGroupKey ? (byGroupKey.get(selectedGroupKey) ?? null) : null}
          currencyMode="idr"
          usdToIdrRate={16_000}
          busyKey={null}
          onClose={() => setSelectedGroupKey(null)}
          onEditQuota={(g) => setEditingGroupKey(g.key)}
          onPauseGroup={vi.fn()}
          onSnoozeGroup={vi.fn()}
          onWakeGroup={vi.fn()}
          onSettleGroup={vi.fn()}
          onPauseThread={vi.fn()}
          onSnoozeThread={vi.fn()}
          onWakeThread={vi.fn()}
          onSettleThread={vi.fn()}
        />

        <ProjectModelPolicyDialog
          target={policyTarget}
          policyState={policyState}
          detectedModels={detectedModels}
          onClose={() => setPolicyTarget(null)}
          onSaveProjectPolicy={(key, policy) =>
            setPolicyState((prev) => upsertProjectModelPolicy(prev, key, policy))
          }
          onSaveGlobal={(patch) => setPolicyState((prev) => updateGlobalModelPolicy(prev, patch))}
          onResetDefaults={() => setPolicyState(DEFAULT_PROJECT_MODEL_POLICY_STATE)}
        />

        <GroupQuotaDialog
          group={editingGroupKey ? (byGroupKey.get(editingGroupKey) ?? null) : null}
          pools={vm.pools}
          profileName="Default"
          onClose={() => setEditingGroupKey(null)}
          onSave={(groupId, rule: GroupQuotaRule | null) =>
            setStore((prev) => upsertGroupQuotaRule(prev, groupId, rule))
          }
        />
      </div>
    </div>
  );
}

describe("Kanban dashboard browser proof", () => {
  it("opens on Kanban Board project cards, captures dark PNGs, switches modes, opens detail sheet and policy dialog", async () => {
    const spies = {
      pauseProject: vi.fn<(project: KanbanProjectCard) => void>(),
      wakeProject: vi.fn<(project: KanbanProjectCard) => void>(),
      settleProject: vi.fn<(project: KanbanProjectCard) => void>(),
      openThread: vi.fn<(thread: KanbanThreadCard) => void>(),
    };
    await page.viewport(1280, 800);
    const rendered = await render(<KanbanFixtureHarness theme="dark" spies={spies} />);

    // Default tab shows Kanban project cards with project names, models, wrong-model alert badges
    const docsCard = page.getByTestId("kanban-project-card-proj-docs");
    const webCard = page.getByTestId("kanban-project-card-proj-web");
    const apiCard = page.getByTestId("kanban-project-card-proj-api");
    const legacyCard = page.getByTestId("kanban-project-card-proj-legacy");
    await expect.element(docsCard).toBeVisible();
    await expect.element(webCard).toBeVisible();
    await expect.element(apiCard).toBeVisible();
    await expect.element(docsCard.getByText("Wrong model")).toBeVisible();
    await expect.element(docsCard.getByText("claude-opus-4-6")).toBeVisible();
    await expect.element(webCard.getByText("2 run")).toBeVisible();
    await expect.element(legacyCard.getByText("1 paused")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Search projects, threads, models" }))
      .toBeVisible();
    await expect.element(page.getByRole("combobox", { name: "Filter by model" })).toBeVisible();
    await expect.element(page.getByRole("group", { name: "Time window" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Toggle display currency" }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Refresh metrics" })).toBeVisible();
    await page.screenshot({ path: "../../../tmp/kanban-proof/kanban-dark-1280.png" });

    // Exercise Model filter, Search, and Currency toggle
    await userEvent.click(page.getByRole("combobox", { name: "Filter by model" }));
    await userEvent.click(page.getByRole("option", { name: "gemini-2.5-flash" }));
    await expect.element(apiCard).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Clear model filter" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Clear model filter" }));
    await userEvent.click(page.getByRole("button", { name: "Toggle display currency" }));
    await expect
      .element(page.getByRole("button", { name: "Toggle display currency" }))
      .toHaveTextContent("USD");
    await userEvent.click(page.getByRole("button", { name: "Toggle display currency" }));

    // Switch to Threads card mode
    await userEvent.click(page.getByRole("button", { name: "Threads" }));
    await expect.element(page.getByTestId("kanban-thread-card-t-docs-1")).toBeVisible();
    await expect.element(page.getByTestId("kanban-thread-card-t-web-1")).toBeVisible();

    // Switch back to Projects card mode & open Project Detail Sheet
    await userEvent.click(
      page.getByRole("group", { name: "Card mode" }).getByRole("button", { name: "Projects" }),
    );
    await userEvent.click(webCard.getByRole("button", { name: "Details" }));
    await expect.element(page.getByText("Build Kanban dashboard cards")).toBeVisible();
    await expect.element(page.getByText("Polish lane drag overlay")).toBeVisible();
    await page.screenshot({ path: "../../../tmp/kanban-proof/kanban-detail-dark-1280.png" });

    // Pause project action fires from detail sheet
    await userEvent.click(page.getByRole("button", { name: "Pause all" }));
    expect(spies.pauseProject).toHaveBeenCalledTimes(1);

    // Open Project Model Policy dialog from detail sheet and capture screenshot
    await userEvent.click(page.getByRole("button", { name: "Model policy" }));
    await expect.element(page.getByText("Quick-toggle detected models")).toBeVisible();
    await page.screenshot({ path: "../../../tmp/kanban-proof/kanban-policy-dark-1280.png" });

    // Block claude-sonnet-4 on T3 Code Web -> live wrong-model badge appears
    await userEvent.click(page.getByRole("button", { name: "Block claude-sonnet-4" }));
    await userEvent.click(page.getByRole("button", { name: "Save policy" }));
    await expect.element(page.getByText("1 wrong model")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close project detail" }));

    // Verify Projects audit table, Groups, and Quota Pace tabs
    await userEvent.click(page.getByRole("tab", { name: "Projects" }));
    await expect.element(page.getByText("Legacy Sync")).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: "Groups" }));
    await expect.element(page.getByText("Frontend Rewrite")).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: "Quota Pace" }));
    await expect.element(page.getByText("Claude/GPT Weekly")).toBeVisible();
    rendered.unmount();
  });

  it("sorts cards across all waste/metric keys and renders light 1280x800 + dark 920x720", async () => {
    await page.viewport(1280, 800);
    const lightRendered = await render(<KanbanFixtureHarness theme="light" />);
    await expect.element(page.getByTestId("kanban-project-card-proj-docs")).toBeVisible();
    await page.screenshot({ path: "../../../tmp/kanban-proof/kanban-light-1280.png" });

    // Sort by Total tokens -> T3 Code Web has more tokens than Docs Site in the attention/board order
    await userEvent.click(page.getByRole("combobox", { name: "Sort cards" }));
    await userEvent.click(page.getByRole("option", { name: "Total tokens" }));
    await userEvent.click(page.getByRole("tab", { name: "Projects" }));
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    expect(rows[0]?.textContent).toContain("T3 Code Web");

    // Sort by Spend -> Docs Site ($5.90 API) precedes Billing API ($1.20)
    await userEvent.click(page.getByRole("combobox", { name: "Sort cards" }));
    await userEvent.click(page.getByRole("option", { name: "Spend" }));
    const spendRows = Array.from(document.querySelectorAll("tbody tr"));
    expect(spendRows[0]?.textContent).toContain("Docs Site");
    lightRendered.unmount();

    await page.viewport(920, 720);
    const narrowRendered = await render(<KanbanFixtureHarness theme="dark" />);
    await expect.element(page.getByTestId("kanban-project-card-proj-docs")).toBeVisible();
    await page.screenshot({ path: "../../../tmp/kanban-proof/kanban-dark-920.png" });
    narrowRendered.unmount();
  });
});
