import {
  ProjectId,
  type EnvironmentId,
  type ParallelWorkWarning,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useMessages } from "../../../../apps/web/src/i18n/messages.ts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  AtSignIcon,
  CalendarClockIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileWarningIcon,
  PlayIcon,
  RocketIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "../../../../apps/web/src/components/ui/popover.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import { cn } from "../../../../apps/web/src/lib/utils.ts";
import { ProviderInstanceIcon } from "../../../../apps/web/src/components/chat/ProviderInstanceIcon.tsx";
import {
  insertThreadContextInActiveComposer,
  startThreadContextPointerDrag,
} from "../../../../apps/web/src/components/chat/threadContextDrag.ts";
import { openSubagentPeek } from "../../../../apps/web/src/components/cue/subagentPeekStore.ts";
import { useComposerDraftStore } from "../../../../apps/web/src/composerDraftStore.ts";
import {
  readAllThreadDeployStatuses,
  readThreadDeployStatus,
  setThreadDeployStatus,
  subscribeThreadDeployStatus,
  type TrackedThreadDeployStatus,
  updateProjectDeployStatus,
} from "../../../../apps/web/src/product/releaseActions.ts";
import {
  deriveProviderEntriesByEnvironment,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../../../apps/web/src/providerInstances.ts";
import {
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../../../apps/web/src/state/environments.ts";
import {
  useActiveSubagentParentProjections,
  useActiveWorkingThreadProjections,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShells,
  useServerConfigs,
} from "../../../../apps/web/src/state/entities.ts";
import { useEnvironmentQuery } from "../../../../apps/web/src/state/query.ts";
import { serverEnvironment } from "../../../../apps/web/src/state/server.ts";
import { threadEnvironment } from "../../../../apps/web/src/state/threads.ts";
import { useAtomCommand } from "../../../../apps/web/src/state/use-atom-command.ts";
import {
  threadTriagePermitted,
  useOrchestrationCommand,
} from "../../../../apps/web/src/state/use-orchestration-command.ts";
import { stackedThreadToast, toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import type { TableSection } from "../planner/data/preferences.ts";
import {
  buildSubagentStatusHints,
  describeThreadPlainly,
  extractActiveProjectionSubagents,
  extractLatestSnippet,
  groupLiveThreads,
  inferUserFirstName,
  isBotThreadId,
  isReadyToShipThread,
  isSubagentThread,
  readSavedUserDisplayName,
  resolveSidebarGreetingPeriod,
  subscribeUserDisplayName,
  type InlineSubagentEntry,
  type ThreadPlainState,
  writeSavedUserDisplayName,
} from "./cueThreadStatus.ts";
import {
  ElapsedLabel,
  SidebarDeployQueueSection,
  summarizeDeployQueue,
} from "./SidebarDeployQueueSection.tsx";
import { isActionableFailedSchedule } from "./sidebarSchedules.logic.ts";
import { type ParallelWorkCard, parallelWorkCards } from "./parallelWorkCards.ts";
import { SidebarSchedulesSection } from "./SidebarSchedulesSection.tsx";
import {
  DEFAULT_SIDEBAR_WIDGETS,
  isDefaultSidebarWidgets,
  readSidebarWidgets,
  resetSidebarWidgets,
  type SidebarWidgetId,
  subscribeSidebarWidgets,
  toggleSidebarWidget,
} from "./sidebarWidgets.ts";
import { startThreadRelease, useCueReleases } from "./useCueReleases.ts";

const RECENT_FINISHED_WINDOW_MS = 20 * 60 * 1000;
const IDLE_RETURN_THRESHOLD_MS = 15 * 60 * 1000;
const WELCOME_BACK_WINDOW_MS = 3 * 60 * 1000;
const EMPTY_SCHEDULED_TASKS: ReadonlyArray<ScheduledTask> = [];
const EMPTY_PARALLEL_WORK: ReadonlyArray<ParallelWorkWarning> = [];
const EMPTY_TRACKED_DEPLOY_STATUSES: ReadonlyArray<TrackedThreadDeployStatus> = [];
const MAX_DEPLOY_PROBE_THREADS = 12;

export { describeThreadPlainly } from "./cueThreadStatus.ts";

function dotClassForTone(tone: ThreadPlainState["tone"]): string {
  switch (tone) {
    case "error":
      return "bg-error";
    case "waiting":
      return "bg-amber-500";
    case "working":
      return "bg-info";
    case "done":
      return "bg-success";
    default:
      return "bg-muted-foreground/50";
  }
}

function SubagentProviderIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly driver?: ProviderDriverKind | null;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, ProviderInstanceEntry>
  >;
}) {
  const envEntries = props.providerEntriesByEnvironment.get(props.environmentId);
  const entry =
    props.providerInstanceId !== null ? envEntries?.get(props.providerInstanceId) : undefined;
  const driverKind = entry?.driverKind ?? props.driver ?? null;
  if (driverKind === null) return null;
  const displayName = entry?.displayName ?? props.providerInstanceId ?? driverKind;
  const showBadge =
    entry !== undefined &&
    entry.accentColor !== undefined &&
    envEntries !== undefined &&
    shouldShowInstanceBadge(entry, envEntries.values());
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0 items-center" />}>
        <ProviderInstanceIcon
          driverKind={driverKind}
          displayName={displayName}
          accentColor={entry?.accentColor}
          acpRegistryAgentId={entry?.acpRegistryAgentId}
          acpRegistryIconUrl={entry?.acpRegistryIconUrl}
          showBadge={showBadge}
          badgeContent="none"
          badgeClassName="h-2 min-w-2 px-0"
          size="compact"
          className="z-auto"
          indicatorBackground="var(--card)"
        />
      </TooltipTrigger>
      <TooltipPopup side="top">{displayName}</TooltipPopup>
    </Tooltip>
  );
}

type ProactiveCard =
  | {
      readonly kind: "approval";
      readonly key: string;
      readonly shell: EnvironmentThreadShell;
      readonly projectTitle: string | null;
      readonly requestId: string | null;
      readonly snippet: string | null;
    }
  | {
      readonly kind: "waiting";
      readonly key: string;
      readonly shell: EnvironmentThreadShell;
      readonly projectTitle: string | null;
      readonly label: string;
      readonly snippet: string | null;
    }
  | {
      readonly kind: "error";
      readonly key: string;
      readonly shell: EnvironmentThreadShell;
      readonly projectTitle: string | null;
      readonly snippet: string | null;
    }
  | {
      readonly kind: "parallel_work";
      readonly key: string;
      readonly card: ParallelWorkCard;
    }
  | {
      readonly kind: "schedule_failed";
      readonly key: string;
      readonly task: ScheduledTask;
      readonly projectTitle: string | null;
    };

export interface CueBrainViewProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly viewSwitch?: ReactNode;
  readonly onSwitchSection?: (section: TableSection) => void;
  readonly onOpenTask?: (environmentId: EnvironmentId, taskId: string) => void;
  readonly onOpenWorker?: (agentKey: string) => void;
}

/**
 * Unified proactive right sidebar: compact briefing header, horizontal side-scroll Needs you
 * deck (with inline actions), dense Working strip, and live Schedules board.
 */
export function CueBrainView(props: CueBrainViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const allShells = useQuietThreadShells();
  const currentProjection = useQuietThreadProjection({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const activeWorkingProjections = useActiveWorkingThreadProjections();
  const activeParentProjections = useActiveSubagentParentProjections();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const providersByEnvironment = useEnvironmentProviders();
  const providerEntriesByEnvironment = useMemo(
    () =>
      deriveProviderEntriesByEnvironment(
        Array.from(providersByEnvironment, ([environmentId, providers]) => {
          const settings = serverConfigs.get(environmentId)?.settings;
          return settings
            ? ([environmentId, providers, settings] as const)
            : ([environmentId, providers] as const);
        }),
      ),
    [providersByEnvironment, serverConfigs],
  );
  const widgets = useSyncExternalStore(
    subscribeSidebarWidgets,
    readSidebarWidgets,
    () => DEFAULT_SIDEBAR_WIDGETS,
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    widgets.schedules
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
    messages,
  );
  const parallelWorkQuery = useEnvironmentQuery(
    widgets.needsYou
      ? serverEnvironment.parallelWorkLive({ environmentId: props.environmentId, input: {} })
      : null,
    messages,
  );
  const parallelWarnings = widgets.needsYou
    ? (parallelWorkQuery.data?.warnings ?? EMPTY_PARALLEL_WORK)
    : EMPTY_PARALLEL_WORK;
  const [dismissedParallelWork, setDismissedParallelWork] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const runScheduledTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "sidebar schedule retry",
  });
  const scheduledTasks = widgets.schedules
    ? (scheduledTasksQuery.data?.tasks ?? EMPTY_SCHEDULED_TASKS)
    : EMPTY_SCHEDULED_TASKS;
  const { releases, dismiss: dismissRelease } = useCueReleases(props.environmentId);
  const envAccess = useTasksWebAccess(props.environmentId);

  const deployStatus = useSyncExternalStore(
    subscribeThreadDeployStatus,
    () => readThreadDeployStatus(props.environmentId, props.threadId),
    () => null,
  );
  const allDeployStatuses = useSyncExternalStore(
    subscribeThreadDeployStatus,
    readAllThreadDeployStatuses,
    () => EMPTY_TRACKED_DEPLOY_STATUSES,
  );

  const [savingAutoDeploy, setSavingAutoDeploy] = useState(false);
  const [startingReleaseKey, setStartingReleaseKey] = useState<string | null>(null);
  const [respondingKey, setRespondingKey] = useState<string | null>(null);
  const [dismissedDeployKeys, setDismissedDeployKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const probedDeployStampRef = useRef<Map<string, string>>(new Map());
  const [dismissedScheduleKeys, setDismissedScheduleKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);
  const [returningFromIdle, setReturningFromIdle] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hiddenAtRef = useRef<number | null>(null);
  const nameEditHandledRef = useRef(false);

  const settleThread = useOrchestrationCommand(
    threadEnvironment.settle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps greeting hour, recent expiry, and welcome-back state synced with wall clock and document visibility
  useEffect(() => {
    let clearTimer: number | null = null;
    let clockInterval: number | null = null;
    const stopClock = () => {
      if (clockInterval !== null) {
        window.clearInterval(clockInterval);
        clockInterval = null;
      }
    };
    const startClock = () => {
      if (clockInterval !== null || document.visibilityState === "hidden") return;
      clockInterval = window.setInterval(() => setNowMs(Date.now()), 60_000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        stopClock();
        return;
      }
      const now = Date.now();
      setNowMs(now);
      startClock();
      const awaySince = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (awaySince !== null && now - awaySince >= IDLE_RETURN_THRESHOLD_MS) {
        setReturningFromIdle(true);
        if (clearTimer !== null) window.clearTimeout(clearTimer);
        clearTimer = window.setTimeout(() => setReturningFromIdle(false), WELCOME_BACK_WINDOW_MS);
      }
    };
    startClock();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopClock();
      document.removeEventListener("visibilitychange", onVisibility);
      if (clearTimer !== null) window.clearTimeout(clearTimer);
    };
  }, []);

  const savedName = useSyncExternalStore(
    subscribeUserDisplayName,
    readSavedUserDisplayName,
    () => null,
  );
  const widgetOptions: ReadonlyArray<{
    readonly id: SidebarWidgetId;
    readonly label: string;
    readonly description: string;
  }> = [
    {
      id: "needsYou",
      label: gt`Needs you`,
      description: gt`Approvals, questions, and errors`,
    },
    {
      id: "working",
      label: gt`Working`,
      description: gt`Active threads, live steps, and subagents`,
    },
    {
      id: "deployQueue",
      label: gt`Merge & deploy queue`,
      description: gt`Background merges, builds, and restarts`,
    },
    {
      id: "recent",
      label: gt`Recent`,
      description: gt`Finished threads ready to ship or settle`,
    },
    {
      id: "schedules",
      label: gt`Schedules`,
      description: gt`Recurring prompts and cron runs`,
    },
  ];
  const anyActivityWidgetEnabled =
    widgets.needsYou || widgets.working || widgets.deployQueue || widgets.recent;
  const anyWidgetEnabled = anyActivityWidgetEnabled || widgets.schedules;

  const inferredFirstName = useMemo(() => {
    const paths: Array<string | null | undefined> = [];
    for (const config of serverConfigs.values()) paths.push(config.cwd);
    for (const project of projects) paths.push(project.workspaceRoot);
    return inferUserFirstName(paths);
  }, [projects, serverConfigs]);

  const effectiveFirstName = savedName !== null ? savedName || null : inferredFirstName;

  const greetingPeriod = resolveSidebarGreetingPeriod(
    new Date(nowMs).getHours(),
    returningFromIdle,
  );
  let greetingText: string;
  switch (greetingPeriod) {
    case "welcome_back":
      greetingText = effectiveFirstName
        ? gt`Welcome back, ${{ name: effectiveFirstName }}.`
        : gt`Welcome back.`;
      break;
    case "morning":
      greetingText = effectiveFirstName
        ? gt`Morning, ${{ name: effectiveFirstName }}.`
        : gt`Good morning.`;
      break;
    case "afternoon":
      greetingText = effectiveFirstName
        ? gt`Afternoon, ${{ name: effectiveFirstName }}.`
        : gt`Good afternoon.`;
      break;
    case "evening":
      greetingText = effectiveFirstName
        ? gt`Evening, ${{ name: effectiveFirstName }}.`
        : gt`Good evening.`;
      break;
  }

  const startEditingName = useCallback(() => {
    nameEditHandledRef.current = false;
    setNameDraft(savedName ?? effectiveFirstName ?? "");
    setEditingName(true);
  }, [effectiveFirstName, savedName]);

  const commitNameEdit = useCallback(() => {
    nameEditHandledRef.current = true;
    writeSavedUserDisplayName(nameDraft);
    setEditingName(false);
  }, [nameDraft]);

  const cancelNameEdit = useCallback(() => {
    nameEditHandledRef.current = true;
    setEditingName(false);
  }, []);

  const projectNameByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(`${project.environmentId}:${project.id}`, project.title);
    }
    return map;
  }, [projects]);

  const localEnvironmentId = usePrimaryEnvironmentId() ?? props.environmentId;
  const remoteMachineTag = (environmentId: EnvironmentId) => {
    if (environmentId === localEnvironmentId) return null;
    const label = serverConfigs.get(environmentId)?.environment.label ?? gt`Remote`;
    return (
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
        {label}
      </span>
    );
  };

  const shellByKey = useMemo(() => {
    const map = new Map<string, EnvironmentThreadShell>();
    for (const shell of allShells) {
      map.set(`${shell.environmentId}:${shell.id}`, shell);
    }
    return map;
  }, [allShells]);

  const projectionByKey = useMemo(() => {
    const map = new Map<string, NonNullable<typeof currentProjection>>();
    for (const entry of [
      currentProjection,
      ...activeWorkingProjections,
      ...activeParentProjections,
    ]) {
      if (!entry) continue;
      map.set(`${entry.environmentId}:${entry.projection.thread.id}`, entry);
    }
    return map;
  }, [activeParentProjections, activeWorkingProjections, currentProjection]);

  const subagentHints = useMemo(
    () => buildSubagentStatusHints(Array.from(projectionByKey.values())),
    [projectionByKey],
  );

  const { liveThreads, subagentThreads } = useMemo(() => {
    const topLevel: Array<{
      readonly shell: EnvironmentThreadShell;
      readonly state: ThreadPlainState;
    }> = [];
    const subagents: Array<{
      readonly shell: EnvironmentThreadShell;
      readonly state: ThreadPlainState;
    }> = [];

    for (const shell of allShells) {
      if (isBotThreadId(shell.id)) continue;
      if (shell.archivedAt !== null) continue;
      const key = `${shell.environmentId}:${shell.id}`;
      const parentShell = shell.lineage.parentThreadId
        ? (shellByKey.get(`${shell.environmentId}:${shell.lineage.parentThreadId}`) ?? null)
        : null;
      const state = describeThreadPlainly(shell, {
        subagentHint: subagentHints.get(key) ?? null,
        parentShell,
        projection: projectionByKey.get(key) ?? null,
      });
      const updatedMs = Date.parse(shell.updatedAt);
      const recentlyTouched =
        Number.isFinite(updatedMs) && nowMs - updatedMs <= RECENT_FINISHED_WINDOW_MS;

      if (isSubagentThread(shell)) {
        if (state.active || (state.tone === "error" && recentlyTouched)) {
          subagents.push({ shell, state });
        }
        continue;
      }

      if (shell.settledAt !== null && !state.active) continue;
      if (state.active || state.tone === "error" || state.needsUser || recentlyTouched) {
        topLevel.push({ shell, state });
      }
    }

    const sortEntries = (
      a: { readonly shell: EnvironmentThreadShell; readonly state: ThreadPlainState },
      b: { readonly shell: EnvironmentThreadShell; readonly state: ThreadPlainState },
    ) => a.state.rank - b.state.rank || b.shell.updatedAt.localeCompare(a.shell.updatedAt);

    topLevel.sort(sortEntries);
    subagents.sort(sortEntries);

    return {
      liveThreads: topLevel.slice(0, 20),
      subagentThreads: subagents.slice(0, 24),
    };
  }, [allShells, nowMs, projectionByKey, shellByKey, subagentHints]);

  const groupedThreads = useMemo(() => groupLiveThreads(liveThreads), [liveThreads]);

  const activeSubagentsByParent = useMemo(() => {
    const map = new Map<string, Array<InlineSubagentEntry>>();
    const seenKeys = new Set<string>();
    for (const item of subagentThreads) {
      if (!item.state.active || !item.shell.lineage.parentThreadId) continue;
      const parentKey = `${item.shell.environmentId}:${item.shell.lineage.parentThreadId}`;
      const childKey = `${item.shell.environmentId}:${item.shell.id}`;
      const hint = subagentHints.get(childKey);
      const providerInstanceId =
        item.shell.runtime?.providerInstanceId ??
        item.shell.modelSelection.instanceId ??
        item.shell.providerInstanceId ??
        hint?.providerInstanceId ??
        null;
      seenKeys.add(childKey);
      const list = map.get(parentKey) ?? [];
      list.push({
        key: childKey,
        id: item.shell.id,
        environmentId: item.shell.environmentId,
        providerEnvironmentId: item.shell.environmentId,
        providerInstanceId,
        driver: hint?.driver ?? null,
        title: formatSubagentDisplayTitle(item.shell.title),
        detail: item.state.activityDetail ?? null,
        tone: item.state.tone,
      });
      map.set(parentKey, list);
    }
    for (const [parentKey, projection] of projectionByKey) {
      for (const entry of extractActiveProjectionSubagents(projection)) {
        if (seenKeys.has(entry.key)) continue;
        seenKeys.add(entry.key);
        const list = map.get(parentKey) ?? [];
        list.push(entry);
        map.set(parentKey, list);
      }
    }
    return map;
  }, [projectionByKey, subagentHints, subagentThreads]);

  const workingThreadKeys = useMemo(
    () => new Set(groupedThreads.working.map(({ shell }) => `${shell.environmentId}:${shell.id}`)),
    [groupedThreads.working],
  );

  const orphanSubagentThreads = useMemo(
    () =>
      subagentThreads.filter((item) => {
        if (!item.state.active) return true;
        const parentId = item.shell.lineage.parentThreadId;
        if (!parentId) return true;
        return !workingThreadKeys.has(`${item.shell.environmentId}:${parentId}`);
      }),
    [subagentThreads, workingThreadKeys],
  );

  const runningSchedules = useMemo(
    () =>
      widgets.schedules ? scheduledTasks.filter((task) => task.lastRunStatus === "running") : [],
    [scheduledTasks, widgets.schedules],
  );

  const failedSchedules = useMemo(
    () =>
      widgets.schedules
        ? scheduledTasks.filter((task) => {
            const dismissKey = `${task.id}:${task.lastRunAt ?? ""}`;
            if (dismissedScheduleKeys.has(dismissKey)) return false;
            const boundThread = task.threadId
              ? (shellByKey.get(`${props.environmentId}:${task.threadId}`) ?? null)
              : null;
            return isActionableFailedSchedule(task, boundThread, nowMs);
          })
        : [],
    [
      dismissedScheduleKeys,
      nowMs,
      props.environmentId,
      scheduledTasks,
      shellByKey,
      widgets.schedules,
    ],
  );

  const activeScheduleCount = useMemo(
    () => (widgets.schedules ? scheduledTasks.filter((task) => task.enabled).length : 0),
    [scheduledTasks, widgets.schedules],
  );

  const completedReleaseStamp = useMemo(
    () =>
      releases
        .filter((job) => job.status === "succeeded" || job.status === "failed")
        .map((job) => `${job.id}:${job.finishedAt ?? job.status}`)
        .join("|"),
    [releases],
  );

  const deployProbeCandidates = useMemo(() => {
    if (!widgets.deployQueue || !envAccess.canReadAgents) return [];
    const seen = new Set<string>();
    const candidates: Array<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly updatedAt: string;
    }> = [];
    for (const shell of allShells) {
      if (shell.environmentId !== props.environmentId) continue;
      if (shell.archivedAt !== null || shell.settledAt !== null) continue;
      if (isBotThreadId(shell.id) || isSubagentThread(shell)) continue;
      const key = `${shell.environmentId}:${shell.id}`;
      if (workingThreadKeys.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        environmentId: shell.environmentId,
        threadId: shell.id,
        updatedAt: shell.updatedAt,
      });
    }
    candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return candidates.slice(0, MAX_DEPLOY_PROBE_THREADS);
  }, [
    allShells,
    envAccess.canReadAgents,
    props.environmentId,
    widgets.deployQueue,
    workingThreadKeys,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes unsettled threads' deploy status across projects when threads update or a release finishes so the universal queue stays current
  useEffect(() => {
    if (deployProbeCandidates.length === 0) return;
    const toProbe = deployProbeCandidates.filter((candidate) => {
      const stampKey = `${candidate.environmentId}:${candidate.threadId}`;
      const stamp = `${candidate.updatedAt}|${completedReleaseStamp}`;
      return probedDeployStampRef.current.get(stampKey) !== stamp;
    });
    if (toProbe.length === 0) return;

    const controller = new AbortController();
    let cursor = 0;
    const client = readTasksWebClient(props.environmentId);
    const worker = async () => {
      while (!controller.signal.aborted && cursor < toProbe.length) {
        const candidate = toProbe[cursor];
        cursor += 1;
        if (!candidate) break;
        const stampKey = `${candidate.environmentId}:${candidate.threadId}`;
        const stamp = `${candidate.updatedAt}|${completedReleaseStamp}`;
        try {
          const status = await client.bots.getDeployStatus({ threadId: candidate.threadId });
          if (controller.signal.aborted) return;
          probedDeployStampRef.current.set(stampKey, stamp);
          setThreadDeployStatus(candidate.environmentId, candidate.threadId, {
            projectId: status.projectId,
            projectTitle: status.projectTitle,
            branch: status.branch,
            headSha: status.headSha,
            undeployedCommits: status.undeployedCommits,
            hasDeployScript: status.hasDeployScript,
            isSelfApp: status.isSelfApp,
            autoDeploy: status.autoDeploy,
            autoRestartApp: status.autoRestartApp,
            deploying: false,
          });
        } catch {
          // Stamp failed probes at this thread/release version so deleted or non-git folders don't re-probe infinitely.
          if (!controller.signal.aborted) {
            probedDeployStampRef.current.set(stampKey, stamp);
          }
        }
      }
    };
    const concurrency = Math.min(3, toProbe.length);
    for (let i = 0; i < concurrency; i += 1) {
      void worker();
    }
    return () => {
      controller.abort();
    };
  }, [completedReleaseStamp, deployProbeCandidates, props.environmentId]);

  const deployStatusByThreadKey = useMemo(() => {
    const map = new Map<string, (typeof allDeployStatuses)[number]["status"]>();
    for (const entry of allDeployStatuses) {
      map.set(`${entry.environmentId}:${entry.threadId}`, entry.status);
    }
    return map;
  }, [allDeployStatuses]);

  const readyDeployCandidates = useMemo(
    () =>
      allDeployStatuses.flatMap((entry) => {
        if (entry.environmentId !== props.environmentId) return [];
        const threadKey = `${entry.environmentId}:${entry.threadId}`;
        if (workingThreadKeys.has(threadKey)) return [];
        const shell = shellByKey.get(threadKey);
        if (!shell || shell.archivedAt !== null || shell.settledAt !== null) return [];
        const deploying = releases.some((r) => {
          const jobStatus: string = r.status;
          return (
            (jobStatus === "running" || jobStatus === "queued") &&
            r.kind === "deploy" &&
            (r.threadId === entry.threadId ||
              (entry.status.projectId !== null && r.projectId === entry.status.projectId))
          );
        });
        return [
          {
            ...entry,
            status: { ...entry.status, deploying },
            threadTitle: shell.title,
            updatedAt: shell.updatedAt,
            isWorktree: shell.worktreePath != null,
          },
        ];
      }),
    [allDeployStatuses, props.environmentId, releases, shellByKey, workingThreadKeys],
  );

  const deployQueueSummary = useMemo(
    () =>
      summarizeDeployQueue({
        releases,
        readyCandidates: readyDeployCandidates,
        dismissedDeployKeys,
      }),
    [dismissedDeployKeys, readyDeployCandidates, releases],
  );

  const { proactiveCards, quietRecent } = useMemo(() => {
    const cards: ProactiveCard[] = [];

    // 1. Threads directly waiting on approval, user input, proposed plan, or error.
    for (const { shell, state } of groupedThreads.needsYou) {
      const projectTitle =
        projectNameByKey.get(`${shell.environmentId}:${shell.projectId}`) ?? null;
      const key = `thread:${shell.environmentId}:${shell.id}`;
      const snippet = extractLatestSnippet(shell);

      if (state.tone === "error") {
        cards.push({ kind: "error", key, shell, projectTitle, snippet });
      } else if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
        const directReq = shell.source.pendingRuntimeRequest;
        const requestId =
          directReq && directReq.kind !== "user_input" && directReq.kind !== "auth_refresh"
            ? directReq.id
            : null;
        cards.push({ kind: "approval", key, shell, projectTitle, requestId, snippet });
      } else {
        cards.push({
          kind: "waiting",
          key,
          shell,
          projectTitle,
          label: state.label,
          snippet,
        });
      }
    }

    // 2. Threads in other checkouts editing the same lines.
    for (const card of parallelWorkCards({
      environmentId: props.environmentId,
      warnings: parallelWarnings,
      shellByKey,
      dismissed: dismissedParallelWork,
    })) {
      cards.push({ kind: "parallel_work", key: card.key, card });
    }

    // 3. Failed scheduled tasks.
    for (const task of failedSchedules) {
      cards.push({
        kind: "schedule_failed",
        key: `sched-err:${task.id}`,
        task,
        projectTitle: projectNameByKey.get(`${props.environmentId}:${task.projectId}`) ?? null,
      });
    }

    return { proactiveCards: cards, quietRecent: groupedThreads.recent };
  }, [
    dismissedParallelWork,
    failedSchedules,
    groupedThreads.needsYou,
    groupedThreads.recent,
    parallelWarnings,
    projectNameByKey,
    props.environmentId,
    shellByKey,
  ]);

  const openThread = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    },
    [navigate],
  );

  const runRelease = useCallback(
    async (environmentId: EnvironmentId, threadId: ThreadId, kind: "merge" | "deploy") => {
      const key = `${environmentId}:${threadId}:${kind}`;
      if (startingReleaseKey === key) return;
      setStartingReleaseKey(key);
      try {
        await startThreadRelease(environmentId, threadId, kind);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title:
              kind === "merge" ? gt`Merging to main in background` : gt`Deploying in background`,
          }),
        );
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: kind === "merge" ? gt`Couldn't start merge` : gt`Couldn't start deploy`,
            description: error instanceof Error ? error.message : gt`Try again.`,
          }),
        );
      } finally {
        setStartingReleaseKey((current) => (current === key ? null : current));
      }
    },
    [gt, startingReleaseKey],
  );

  const handleApprovalDecision = useCallback(
    async (
      cardKey: string,
      shell: EnvironmentThreadShell,
      requestId: string,
      decision: "accept" | "decline",
    ) => {
      if (respondingKey === cardKey) return;
      setRespondingKey(cardKey);
      try {
        const result = await respondToApproval({
          environmentId: shell.environmentId,
          input: { threadId: shell.id, requestId: requestId as never, decision },
        });
        if (result._tag === "Success") {
          toastManager.add(
            stackedThreadToast({
              type: decision === "decline" ? "info" : "success",
              title:
                decision === "decline"
                  ? gt`Denied request on ${{ title: shell.title }}`
                  : gt`Approved request on ${{ title: shell.title }}`,
            }),
          );
        } else {
          openThread(shell.environmentId, shell.id);
        }
      } finally {
        setRespondingKey((current) => (current === cardKey ? null : current));
      }
    },
    [gt, openThread, respondToApproval, respondingKey],
  );

  const toggleAutoDeploy = useCallback(async () => {
    if (!deployStatus?.projectId || savingAutoDeploy) return;
    const projectId = ProjectId.make(deployStatus.projectId);
    const nextEnabled = !deployStatus.autoDeploy;
    setSavingAutoDeploy(true);
    try {
      const saved = await readTasksWebClient(props.environmentId).bots.setProjectReleasePrefs({
        projectId,
        autoDeploy: nextEnabled,
      });
      updateProjectDeployStatus(props.environmentId, saved.projectId, (cur) => ({
        ...cur,
        autoDeploy: saved.autoDeploy,
        autoRestartApp: saved.autoRestartApp,
      }));
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't update auto-deploy`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
    } finally {
      setSavingAutoDeploy(false);
    }
  }, [deployStatus, gt, props.environmentId, savingAutoDeploy]);

  const workingTotal = groupedThreads.working.length + runningSchedules.length;
  const hasVisibleActivity =
    (widgets.needsYou && proactiveCards.length > 0) ||
    (widgets.working && workingTotal > 0) ||
    (widgets.deployQueue && deployQueueSummary.totalCount > 0) ||
    (widgets.recent && quietRecent.length > 0);

  // Build crisp 1-line status briefing under the greeting.
  const briefingParts: Array<{ readonly text: string; readonly emphasis?: "amber" | "info" }> = [];
  if (widgets.needsYou && proactiveCards.length > 0) {
    briefingParts.push({
      text: gt`${{ count: proactiveCards.length }} need you`,
      emphasis: "amber",
    });
  }
  if (widgets.working && workingTotal > 0) {
    briefingParts.push({
      text: gt`${{ count: workingTotal }} working`,
      emphasis: "info",
    });
  }
  if (widgets.deployQueue) {
    const runningDeploys = deployQueueSummary.runningJobs.length;
    const queuedDeploys = deployQueueSummary.queuedJobs.length;
    if (runningDeploys > 0 && queuedDeploys > 0) {
      briefingParts.push({
        text: gt`${{ running: runningDeploys }} deploying · ${{ queued: queuedDeploys }} queued`,
        emphasis: "info",
      });
    } else if (runningDeploys > 0) {
      briefingParts.push({
        text: gt`${{ count: runningDeploys }} deploying`,
        emphasis: "info",
      });
    } else if (queuedDeploys > 0) {
      briefingParts.push({
        text: gt`${{ count: queuedDeploys }} queued to deploy`,
        emphasis: "info",
      });
    } else if (deployQueueSummary.failedJobs.length > 0) {
      briefingParts.push({
        text: gt`${{ count: deployQueueSummary.failedJobs.length }} deploy failed`,
        emphasis: "amber",
      });
    } else if (deployQueueSummary.restartJobs.length > 0) {
      briefingParts.push({
        text: gt`Restart ready`,
        emphasis: "info",
      });
    }
  }
  if (briefingParts.length === 0) {
    briefingParts.push({
      text:
        widgets.schedules && activeScheduleCount > 0
          ? gt`All quiet · ${{ count: activeScheduleCount }} scheduled`
          : gt`All quiet`,
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* 1. Compact Editorial Greeting Header (no tabs, quiet voice icons) */}
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/75 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          {editingName ? (
            <div className="flex min-w-0 items-center">
              <input
                type="text"
                autoFocus
                maxLength={32}
                value={nameDraft}
                placeholder={gt`Your name`}
                aria-label={gt`Display name`}
                onChange={(event) => setNameDraft(event.target.value)}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitNameEdit();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    cancelNameEdit();
                  }
                }}
                onBlur={() => {
                  if (!nameEditHandledRef.current) {
                    commitNameEdit();
                  }
                }}
                className="w-full max-w-[160px] rounded-sm border border-border/80 bg-background px-1.5 py-0 font-serif text-[14px] leading-[18px] font-medium text-foreground outline-none focus:border-ring"
              />
            </div>
          ) : (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={startEditingName}
                      className="min-w-0 cursor-pointer truncate rounded-sm text-left font-serif text-[15px] leading-tight font-medium tracking-[-0.01em] text-foreground transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                    />
                  }
                >
                  {greetingText}
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  {effectiveFirstName ? gt`Click to change your name` : gt`Click to set your name`}
                </TooltipPopup>
              </Tooltip>
              {effectiveFirstName === null ? (
                <button
                  type="button"
                  onClick={startEditingName}
                  className="shrink-0 cursor-pointer rounded px-1 py-0 text-[10.5px] font-normal text-muted-foreground/75 transition-colors hover:bg-accent/60 hover:text-foreground"
                >
                  {gt`Set name`}
                </button>
              ) : null}
            </div>
          )}
          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            {briefingParts.map((part, idx) => (
              <span key={part.text} className="inline-flex items-center gap-1">
                {idx > 0 ? <span className="opacity-45">·</span> : null}
                <span
                  className={cn(
                    part.emphasis === "amber"
                      ? "font-medium text-amber-500"
                      : part.emphasis === "info"
                        ? "font-medium text-info-foreground"
                        : "",
                  )}
                >
                  {part.text}
                </span>
              </span>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {deployStatus && deployStatus.hasDeployScript && deployStatus.projectId ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    disabled={savingAutoDeploy}
                    aria-pressed={deployStatus.autoDeploy}
                    onClick={() => void toggleAutoDeploy()}
                    className={cn(
                      "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors disabled:opacity-60",
                      deployStatus.autoDeploy
                        ? "border-success/45 bg-success/12 text-success-foreground hover:border-success/75"
                        : "border-border bg-transparent text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                {deployStatus.autoDeploy ? gt`Auto` : gt`Auto off`}
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {deployStatus.isSelfApp
                  ? gt`Auto-deploy ${{ project: deployStatus.projectTitle }} in background (restart Cue when ready)`
                  : gt`Auto-deploy ${{ project: deployStatus.projectTitle }} and restart automatically`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <Popover>
            <Tooltip>
              <TooltipTrigger
                render={
                  <PopoverTrigger
                    aria-label={gt`Customize sidebar widgets`}
                    className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  />
                }
              >
                <SlidersHorizontalIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">{gt`Customize widgets`}</TooltipPopup>
            </Tooltip>
            <PopoverPopup align="end" width="sm" padding="compact">
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">{gt`Widgets`}</span>
                  {!isDefaultSidebarWidgets(widgets) ? (
                    <button
                      type="button"
                      onClick={() => resetSidebarWidgets()}
                      className="text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {gt`Reset`}
                    </button>
                  ) : null}
                </div>
                <div className="flex flex-col gap-2">
                  {widgetOptions.map((option) => (
                    <label
                      key={option.id}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-md py-0.5"
                    >
                      <span className="flex min-w-0 flex-col">
                        <span className="text-xs font-medium text-foreground">{option.label}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                      <Switch
                        checked={widgets[option.id]}
                        onCheckedChange={() => toggleSidebarWidget(option.id)}
                        aria-label={option.label}
                      />
                    </label>
                  ))}
                </div>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>

      {/* 2. Live Activity widgets (Needs you, Working, Recent) */}
      {anyActivityWidgetEnabled || !anyWidgetEnabled ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-3 py-3">
          {!anyWidgetEnabled ? (
            <div className="flex flex-col items-start gap-2 px-1 py-4">
              <p className="text-xs text-muted-foreground">{gt`All sidebar widgets are hidden.`}</p>
              <Button size="xs" variant="outline" onClick={() => resetSidebarWidgets()}>
                {gt`Restore defaults`}
              </Button>
            </div>
          ) : !hasVisibleActivity ? (
            <div className="px-1 py-4 text-xs text-muted-foreground">
              {gt`All quiet. Threads needing you and active work show here.`}
            </div>
          ) : null}

          {/* Needs You vertical list (auto-hides when 0) */}
          {widgets.needsYou && proactiveCards.length > 0 ? (
            <section aria-label={gt`Needs you`} className="flex shrink-0 flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
                  <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                    {gt`Needs you`}
                  </span>
                </div>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {proactiveCards.length}
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                {proactiveCards.map((card) => {
                  if (card.kind === "approval") {
                    const busy = respondingKey === card.key;
                    return (
                      <div
                        key={card.key}
                        className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onPointerDown={(event) =>
                              startThreadContextPointerDrag(
                                event.nativeEvent,
                                {
                                  environmentId: card.shell.environmentId,
                                  threadId: card.shell.id,
                                },
                                card.shell.title,
                              )
                            }
                            onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
                              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                                {card.shell.title}
                              </span>
                            </div>
                            {card.projectTitle ? (
                              <span className="truncate pl-3.5 text-xs text-muted-foreground">
                                {card.projectTitle}
                              </span>
                            ) : null}
                          </button>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {card.requestId ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleApprovalDecision(
                                      card.key,
                                      card.shell,
                                      card.requestId!,
                                      "accept",
                                    )
                                  }
                                  className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                                >
                                  {gt`Approve`}
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleApprovalDecision(
                                      card.key,
                                      card.shell,
                                      card.requestId!,
                                      "decline",
                                    )
                                  }
                                  className="rounded-md border border-border bg-muted/60 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                                >
                                  {gt`Deny`}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                                className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                              >
                                {gt`Open`}
                              </button>
                            )}
                          </div>
                        </div>
                        {card.snippet ? (
                          <p className="truncate pl-3.5 text-[11px] text-muted-foreground">
                            {card.snippet}
                          </p>
                        ) : null}
                      </div>
                    );
                  }

                  if (card.kind === "waiting") {
                    return (
                      <div
                        key={card.key}
                        className="flex flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onPointerDown={(event) =>
                              startThreadContextPointerDrag(
                                event.nativeEvent,
                                {
                                  environmentId: card.shell.environmentId,
                                  threadId: card.shell.id,
                                },
                                card.shell.title,
                              )
                            }
                            onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
                              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                                {card.shell.title}
                              </span>
                            </div>
                            {card.projectTitle ? (
                              <span className="truncate pl-3.5 text-xs text-muted-foreground">
                                {card.projectTitle}
                              </span>
                            ) : null}
                          </button>
                          <button
                            type="button"
                            onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                            className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                          >
                            {card.label === "Plan ready" ? gt`Review` : gt`Reply`}
                          </button>
                        </div>
                        {card.snippet ? (
                          <p className="truncate pl-3.5 text-[11px] text-muted-foreground">
                            {card.snippet}
                          </p>
                        ) : null}
                      </div>
                    );
                  }

                  if (card.kind === "error") {
                    return (
                      <div
                        key={card.key}
                        className="flex flex-col gap-1 rounded-lg border border-error/30 bg-error-surface/65 px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onPointerDown={(event) =>
                              startThreadContextPointerDrag(
                                event.nativeEvent,
                                {
                                  environmentId: card.shell.environmentId,
                                  threadId: card.shell.id,
                                },
                                card.shell.title,
                              )
                            }
                            onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <AlertCircleIcon className="size-3.5 shrink-0 text-error-foreground" />
                              <span className="truncate text-[13px] leading-snug font-medium text-error-foreground">
                                {card.shell.title}
                              </span>
                            </div>
                            {card.projectTitle ? (
                              <span className="truncate pl-5.5 text-xs text-error-foreground/75">
                                {card.projectTitle}
                              </span>
                            ) : null}
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openThread(card.shell.environmentId, card.shell.id)}
                              className="rounded-md border border-error/30 bg-card/80 px-2 py-1 text-xs font-medium text-error-foreground transition-colors hover:bg-card"
                            >
                              {gt`Inspect`}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void settleThread({
                                  environmentId: card.shell.environmentId,
                                  input: { threadId: card.shell.id },
                                })
                              }
                              aria-label={gt`Settle ${{ title: card.shell.title }}`}
                              className="rounded p-1 text-error-foreground/75 transition-colors hover:bg-error/15 hover:text-error-foreground"
                            >
                              <CheckIcon className="size-3.5" />
                            </button>
                          </div>
                        </div>
                        {card.snippet ? (
                          <p className="truncate pl-5.5 text-[11px] text-error-foreground/80">
                            {card.snippet}
                          </p>
                        ) : null}
                      </div>
                    );
                  }

                  if (card.kind === "parallel_work") {
                    const { left, right, paths } = card.card;
                    const [firstPath] = paths;
                    return (
                      <div
                        key={card.key}
                        className="flex flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <div className="flex min-w-0 items-center gap-2">
                              <FileWarningIcon
                                className={cn(
                                  "size-3.5 shrink-0",
                                  card.card.level === "conflict"
                                    ? "text-error-foreground"
                                    : "text-amber-500",
                                )}
                              />
                              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                                {card.card.level === "conflict"
                                  ? gt`Edits will conflict`
                                  : gt`Edits overlap`}
                              </span>
                            </div>
                            {firstPath ? (
                              <span className="truncate pl-5.5 font-mono text-[11px] text-muted-foreground">
                                {paths.length > 1
                                  ? gt`${{ path: firstPath.path }} and ${{ count: paths.length - 1 }} more`
                                  : firstPath.path}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setDismissedParallelWork((current) =>
                                new Set(current).add(card.card.dismissKey),
                              )
                            }
                            aria-label={gt`Dismiss`}
                            className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <XIcon className="size-3.5" />
                          </button>
                        </div>
                        <div className="flex min-w-0 items-center gap-1 pl-5.5">
                          {[left, right].map((shell) => (
                            <button
                              key={shell.id}
                              type="button"
                              onPointerDown={(event) =>
                                startThreadContextPointerDrag(
                                  event.nativeEvent,
                                  { environmentId: shell.environmentId, threadId: shell.id },
                                  shell.title,
                                )
                              }
                              onClick={() => openThread(shell.environmentId, shell.id)}
                              className="inline-flex min-w-0 flex-1 items-center gap-1 rounded-md border border-border bg-card/80 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                            >
                              <span className="truncate">{shell.title}</span>
                              <ArrowUpRightIcon className="size-3 shrink-0 text-muted-foreground" />
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  }

                  // Failed scheduled task
                  return (
                    <div
                      key={card.key}
                      className="flex flex-col gap-1 rounded-lg border border-error/30 bg-error-surface/65 px-2.5 py-2 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onPointerDown={(event) => {
                            if (card.task.threadId) {
                              startThreadContextPointerDrag(
                                event.nativeEvent,
                                {
                                  environmentId: props.environmentId,
                                  threadId: card.task.threadId,
                                },
                                card.task.title,
                              );
                            }
                          }}
                          onClick={() => {
                            if (card.task.threadId)
                              openThread(props.environmentId, card.task.threadId);
                          }}
                          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <AlertCircleIcon className="size-3.5 shrink-0 text-error-foreground" />
                            <span className="truncate text-[13px] leading-snug font-medium text-error-foreground">
                              {card.task.title}
                            </span>
                          </div>
                          {card.projectTitle ? (
                            <span className="truncate pl-5.5 text-xs text-error-foreground/75">
                              {card.projectTitle}
                            </span>
                          ) : null}
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              void runScheduledTaskNow({
                                environmentId: props.environmentId,
                                input: { id: card.task.id },
                              }).then((result) => {
                                const nextThreadId =
                                  result._tag === "Success" ? result.value?.task.threadId : null;
                                if (nextThreadId) {
                                  openThread(props.environmentId, nextThreadId);
                                }
                              })
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-error/30 bg-card/80 px-2 py-1 text-xs font-medium text-error-foreground transition-colors hover:bg-card"
                          >
                            <PlayIcon className="size-2.5" />
                            <span>{gt`Retry`}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const dismissKey = `${card.task.id}:${card.task.lastRunAt ?? ""}`;
                              setDismissedScheduleKeys((current) => {
                                const next = new Set(current);
                                next.add(dismissKey);
                                return next;
                              });
                            }}
                            aria-label={gt`Dismiss failed schedule`}
                            className="rounded p-1 text-error-foreground/75 transition-colors hover:bg-error/15 hover:text-error-foreground"
                          >
                            <XIcon className="size-3.5" />
                          </button>
                        </div>
                      </div>
                      {card.task.lastRunError ? (
                        <p className="truncate pl-5.5 text-[11px] text-error-foreground/80">
                          {card.task.lastRunError}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Working section (auto-hides when 0) */}
          {widgets.working && workingTotal > 0 ? (
            <section aria-label={gt`Working`} className="flex shrink-0 flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-1.5 shrink-0 rounded-full bg-info" />
                  <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                    {gt`Working`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {orphanSubagentThreads.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setSubagentsExpanded((current) => !current)}
                      className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <span>
                        {orphanSubagentThreads.length === 1
                          ? gt`1 other subagent`
                          : gt`${{ count: orphanSubagentThreads.length }} other subagents`}
                      </span>
                      {subagentsExpanded ? (
                        <ChevronDownIcon className="size-2.5" />
                      ) : (
                        <ChevronRightIcon className="size-2.5" />
                      )}
                    </button>
                  ) : null}
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {workingTotal}
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                {runningSchedules.map((task) => {
                  const projectTitle = projectNameByKey.get(
                    `${props.environmentId}:${task.projectId}`,
                  );
                  return (
                    <button
                      key={`run-sched:${task.id}`}
                      type="button"
                      onPointerDown={(event) => {
                        if (task.threadId) {
                          startThreadContextPointerDrag(
                            event.nativeEvent,
                            { environmentId: props.environmentId, threadId: task.threadId },
                            task.title,
                          );
                        }
                      }}
                      onClick={() => {
                        if (task.threadId) openThread(props.environmentId, task.threadId);
                      }}
                      className="flex w-full flex-col gap-0.5 rounded-lg border border-border bg-card px-2.5 py-2 text-left text-foreground/90 transition-colors hover:bg-accent/55"
                    >
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <CalendarClockIcon className="size-3.5 shrink-0 text-info-foreground" />
                          <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                            {task.title}
                          </span>
                        </div>
                        <ElapsedLabel startedAt={task.lastRunAt} />
                      </div>
                      {projectTitle ? (
                        <span className="truncate pl-5.5 text-xs text-muted-foreground">
                          {projectTitle}
                        </span>
                      ) : null}
                    </button>
                  );
                })}

                {groupedThreads.working.map(({ shell, state }) => {
                  const threadKey = `${shell.environmentId}:${shell.id}`;
                  const projectTitle = projectNameByKey.get(
                    `${shell.environmentId}:${shell.projectId}`,
                  );
                  const remoteTag = remoteMachineTag(shell.environmentId);
                  const isCurrent =
                    shell.environmentId === props.environmentId && shell.id === props.threadId;
                  const activeChildren = activeSubagentsByParent.get(threadKey) ?? [];
                  const stepLabel =
                    state.activityDetail ??
                    (state.label === "Thinking"
                      ? gt`Thinking…`
                      : state.label === "Waiting"
                        ? gt`Waiting on background work…`
                        : state.label === "Working"
                          ? gt`Working…`
                          : state.label);
                  const subagentCountLabel =
                    activeChildren.length === 1
                      ? gt`1 subagent`
                      : activeChildren.length > 1
                        ? gt`${{ count: activeChildren.length }} subagents`
                        : null;

                  return (
                    <div
                      key={threadKey}
                      className={cn(
                        "group flex flex-col rounded-lg border border-border bg-card px-2.5 py-1.5 transition-colors",
                        isCurrent ? "ring-1 ring-border" : "hover:bg-accent/35",
                      )}
                    >
                      <div className="flex min-w-0 items-start justify-between gap-1.5">
                        <button
                          type="button"
                          onPointerDown={(event) =>
                            startThreadContextPointerDrag(
                              event.nativeEvent,
                              { environmentId: shell.environmentId, threadId: shell.id },
                              shell.title,
                            )
                          }
                          onClick={() => openThread(shell.environmentId, shell.id)}
                          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                        >
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <span
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  dotClassForTone(state.tone),
                                )}
                              />
                              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                                {shell.title}
                              </span>
                            </div>
                            <ElapsedLabel
                              startedAt={
                                state.startedAt ??
                                shell.runtime?.activityStartedAt ??
                                shell.latestRun?.startedAt
                              }
                            />
                          </div>
                          {projectTitle || subagentCountLabel || remoteTag || stepLabel ? (
                            <div className="flex min-w-0 items-center gap-1.5 pl-3.5 text-xs text-muted-foreground">
                              {projectTitle ? (
                                <span className="max-w-[45%] shrink-0 truncate">
                                  {projectTitle}
                                </span>
                              ) : null}
                              {projectTitle && subagentCountLabel ? (
                                <span aria-hidden="true" className="shrink-0 opacity-50">
                                  ·
                                </span>
                              ) : null}
                              {subagentCountLabel ? (
                                <span className="shrink-0">{subagentCountLabel}</span>
                              ) : null}
                              {remoteTag}
                              {(projectTitle || subagentCountLabel || remoteTag) && stepLabel ? (
                                <span aria-hidden="true" className="shrink-0 opacity-50">
                                  ·
                                </span>
                              ) : null}
                              {stepLabel ? (
                                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-info-foreground/90">
                                  {stepLabel}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </button>
                        {!isCurrent ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  onClick={() => {
                                    insertThreadContextInActiveComposer([
                                      {
                                        environmentId: shell.environmentId,
                                        threadId: shell.id,
                                        title: shell.title,
                                      },
                                    ]);
                                  }}
                                  aria-label={gt`Mention ${{ title: shell.title }} in chat`}
                                  className="mt-0.5 shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent hover:text-foreground"
                                />
                              }
                            >
                              <AtSignIcon className="size-3" />
                            </TooltipTrigger>
                            <TooltipPopup side="top">{gt`Mention in chat`}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </div>

                      {activeChildren.length > 0 ? (
                        <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5 pl-3.5">
                          {activeChildren.map((child) => (
                            <div
                              key={`inline-sub:${child.key}`}
                              className="group flex w-full min-w-0 items-center justify-between gap-1 rounded-md transition-colors hover:bg-accent/55"
                            >
                              <button
                                type="button"
                                onPointerDown={(event) => {
                                  if (child.id) {
                                    startThreadContextPointerDrag(
                                      event.nativeEvent,
                                      { environmentId: child.environmentId, threadId: child.id },
                                      child.title,
                                    );
                                  }
                                }}
                                onClick={() => {
                                  if (child.id) {
                                    openSubagentPeek({
                                      environmentId: child.environmentId,
                                      threadId: child.id,
                                      title: child.title,
                                      parentRef: scopeThreadRef(
                                        props.environmentId,
                                        props.threadId,
                                      ),
                                    });
                                  } else {
                                    openThread(child.environmentId, shell.id);
                                  }
                                }}
                                className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-0.5 text-left"
                              >
                                <span
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    dotClassForTone(child.tone),
                                  )}
                                />
                                <SubagentProviderIcon
                                  environmentId={child.providerEnvironmentId}
                                  providerInstanceId={child.providerInstanceId}
                                  driver={child.driver}
                                  providerEntriesByEnvironment={providerEntriesByEnvironment}
                                />
                                <span
                                  className={cn(
                                    "truncate text-xs font-medium text-foreground",
                                    child.detail ? "max-w-[55%] shrink-0" : "min-w-0 flex-1",
                                  )}
                                >
                                  {child.title}
                                </span>
                                {child.detail ? (
                                  <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                                    · {child.detail}
                                  </span>
                                ) : null}
                              </button>
                              <button
                                type="button"
                                aria-label={gt`Open ${{ title: child.title }} in full thread`}
                                onClick={() =>
                                  openThread(child.environmentId, child.id ?? shell.id)
                                }
                                className="shrink-0 rounded p-1 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
                              >
                                <ArrowUpRightIcon className="size-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {/* Overflow list only for subagents not already rendered inline under a working parent */}
                {subagentsExpanded && orphanSubagentThreads.length > 0 ? (
                  <div className="mt-0.5 flex flex-col gap-0.5 rounded-lg border border-border/60 bg-card/60 p-1.5">
                    {orphanSubagentThreads.map(({ shell, state }) => {
                      const displayTitle = formatSubagentDisplayTitle(shell.title);
                      const hint = subagentHints.get(`${shell.environmentId}:${shell.id}`);
                      const providerInstanceId =
                        shell.runtime?.providerInstanceId ??
                        shell.modelSelection.instanceId ??
                        shell.providerInstanceId ??
                        hint?.providerInstanceId ??
                        null;
                      return (
                        <div
                          key={`sub:${shell.environmentId}:${shell.id}`}
                          className="flex w-full items-center justify-between gap-1 rounded-md text-xs transition-colors hover:bg-accent/55"
                        >
                          <button
                            type="button"
                            onPointerDown={(event) =>
                              startThreadContextPointerDrag(
                                event.nativeEvent,
                                { environmentId: shell.environmentId, threadId: shell.id },
                                displayTitle,
                              )
                            }
                            onClick={() =>
                              openSubagentPeek({
                                environmentId: shell.environmentId,
                                threadId: shell.id,
                                title: displayTitle,
                                parentRef: scopeThreadRef(props.environmentId, props.threadId),
                              })
                            }
                            className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left"
                          >
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                dotClassForTone(state.tone),
                              )}
                            />
                            <SubagentProviderIcon
                              environmentId={shell.environmentId}
                              providerInstanceId={providerInstanceId}
                              driver={hint?.driver ?? null}
                              providerEntriesByEnvironment={providerEntriesByEnvironment}
                            />
                            <span className="truncate font-medium text-foreground">
                              {displayTitle}
                            </span>
                            {state.activityDetail ? (
                              <span className="truncate text-[11px] text-muted-foreground">
                                · {state.activityDetail}
                              </span>
                            ) : null}
                          </button>
                          <button
                            type="button"
                            aria-label={gt`Open ${{ title: displayTitle }} in full thread`}
                            onClick={() => openThread(shell.environmentId, shell.id)}
                            className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <ArrowUpRightIcon className="size-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Dedicated Merge & Deploy Queue widget (auto-hides when empty) */}
          {widgets.deployQueue ? (
            <SidebarDeployQueueSection
              environmentId={props.environmentId}
              summary={deployQueueSummary}
              onOpenThread={openThread}
              onResolveConflicts={(environmentId, job, conflict) => {
                const target = scopeThreadRef(environmentId, job.threadId);
                const store = useComposerDraftStore.getState();
                const ask = `Merge origin/${conflict.baseBranch} into this branch, resolve the merge conflicts in ${conflict.files}, verify the build/tests, and commit the merge so we can deploy again.`;
                const existing = store.getComposerDraft(target)?.prompt ?? "";
                if (!existing.includes(ask)) {
                  store.setPrompt(
                    target,
                    `${existing}${existing && !/\s$/.test(existing) ? "\n\n" : ""}${ask}`,
                  );
                }
                openThread(environmentId, job.threadId);
              }}
              onDismissRelease={dismissRelease}
              onDismissReadyDeploy={(key) => {
                setDismissedDeployKeys((current) => {
                  const next = new Set(current);
                  next.add(key);
                  return next;
                });
              }}
            />
          ) : null}

          {/* Recent threads list with subtle hover Deploy / Settle */}
          {widgets.recent && quietRecent.length > 0 ? (
            <section aria-label={gt`Recent`} className="flex shrink-0 flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                  {gt`Recent`}
                </span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {quietRecent.length}
                </span>
              </div>
              <div className="flex flex-col gap-1">
                {quietRecent.map((entry) => {
                  const { shell, state } = entry;
                  const projectTitle = projectNameByKey.get(
                    `${shell.environmentId}:${shell.projectId}`,
                  );
                  const remoteTag = remoteMachineTag(shell.environmentId);
                  const isCurrent =
                    shell.environmentId === props.environmentId && shell.id === props.threadId;
                  const hasActiveThreadRelease =
                    shell.environmentId === props.environmentId &&
                    releases.some((r) => {
                      const status: string = r.status;
                      return (
                        (status === "running" || status === "queued") && r.threadId === shell.id
                      );
                    });
                  const releaseActionKey = `${shell.environmentId}:${shell.id}:deploy`;
                  const rowDeployStatus = deployStatusByThreadKey.get(
                    `${shell.environmentId}:${shell.id}`,
                  );
                  const canShip =
                    isReadyToShipThread(entry, rowDeployStatus) && !hasActiveThreadRelease;
                  return (
                    <div
                      key={`rec:${shell.environmentId}:${shell.id}`}
                      className={cn(
                        "group flex items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 transition-colors",
                        isCurrent
                          ? "bg-card text-foreground ring-1 ring-border/70"
                          : "text-foreground/90 hover:bg-accent/55",
                      )}
                    >
                      <button
                        type="button"
                        onPointerDown={(event) =>
                          startThreadContextPointerDrag(
                            event.nativeEvent,
                            { environmentId: shell.environmentId, threadId: shell.id },
                            shell.title,
                          )
                        }
                        onClick={() => openThread(shell.environmentId, shell.id)}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              dotClassForTone(state.tone),
                            )}
                          />
                          <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                            {shell.title}
                          </span>
                        </div>
                        {projectTitle || remoteTag ? (
                          <div className="flex min-w-0 items-center gap-1.5 pl-3.5 text-xs text-muted-foreground">
                            {projectTitle ? <span className="truncate">{projectTitle}</span> : null}
                            {remoteTag}
                          </div>
                        ) : null}
                      </button>
                      <div className="flex shrink-0 items-center gap-0.5">
                        {!isCurrent ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  onClick={() => {
                                    insertThreadContextInActiveComposer([
                                      {
                                        environmentId: shell.environmentId,
                                        threadId: shell.id,
                                        title: shell.title,
                                      },
                                    ]);
                                  }}
                                  aria-label={gt`Mention ${{ title: shell.title }} in chat`}
                                  className="rounded p-1 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent hover:text-foreground"
                                />
                              }
                            >
                              <AtSignIcon className="size-3" />
                            </TooltipTrigger>
                            <TooltipPopup side="top">{gt`Mention in chat`}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                        {canShip ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  disabled={startingReleaseKey === releaseActionKey}
                                  onClick={() =>
                                    void runRelease(shell.environmentId, shell.id, "deploy")
                                  }
                                  aria-label={gt`Deploy ${{ title: shell.title }}`}
                                  className="rounded p-1 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent hover:text-foreground disabled:opacity-50"
                                />
                              }
                            >
                              <RocketIcon className="size-3" />
                            </TooltipTrigger>
                            <TooltipPopup side="top">{gt`Merge & deploy`}</TooltipPopup>
                          </Tooltip>
                        ) : null}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() =>
                                  void settleThread({
                                    environmentId: shell.environmentId,
                                    input: { threadId: shell.id },
                                  })
                                }
                                aria-label={gt`Settle ${{ title: shell.title }}`}
                                className="rounded p-1 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent hover:text-foreground"
                              />
                            }
                          >
                            <CheckIcon className="size-3" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">{gt`Settle`}</TooltipPopup>
                        </Tooltip>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* 3. Optional Schedules widget (off by default; toggle in Widgets menu) */}
      {widgets.schedules ? (
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col bg-card/20 px-3 py-2.5",
            anyActivityWidgetEnabled ? "border-t border-border/80" : "",
          )}
        >
          <SidebarSchedulesSection
            environmentId={props.environmentId}
            projectId={props.projectId}
            tasks={scheduledTasks}
            timeZone={scheduledTasksQuery.data?.timeZone}
            loading={scheduledTasksQuery.isPending}
            errorMessage={scheduledTasksQuery.error}
            className="min-h-0 flex-1"
          />
        </div>
      ) : null}
    </div>
  );
}
