import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { collectStudioThreadKeys } from "@t3tools/client-runtime/studio-threads";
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
  GitBranchIcon,
  PlayIcon,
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
  useProjects,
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
  deriveRightSidebarActivity,
  inferUserFirstName,
  isSubagentThread,
  type NeedsYouThreadEntry,
  readSavedUserDisplayName,
  resolveSidebarGreetingPeriod,
  subscribeUserDisplayName,
  type WorkingSubagentItem,
  writeSavedUserDisplayName,
} from "./cueThreadStatus.ts";
import {
  ElapsedLabel,
  SidebarDeployingSection,
  SidebarReadyToDeploySection,
  summarizeDeployQueue,
} from "./SidebarDeployQueueSection.tsx";
import { isActionableFailedSchedule } from "./sidebarSchedules.logic.ts";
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
import { useCueReleases } from "./useCueReleases.ts";

const IDLE_RETURN_THRESHOLD_MS = 15 * 60 * 1000;
const WELCOME_BACK_WINDOW_MS = 3 * 60 * 1000;
const EMPTY_SCHEDULED_TASKS: ReadonlyArray<ScheduledTask> = [];
const EMPTY_TRACKED_DEPLOY_STATUSES: ReadonlyArray<TrackedThreadDeployStatus> = [];
const MAX_DEPLOY_PROBE_THREADS = 12;

function SubagentProviderIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, ProviderInstanceEntry>
  >;
}) {
  const envEntries = props.providerEntriesByEnvironment.get(props.environmentId);
  const entry =
    props.providerInstanceId !== null ? envEntries?.get(props.providerInstanceId) : undefined;
  const driverKind = entry?.driverKind ?? null;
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

/**
 * Isolated greeting line so wall-clock minute/visibility ticks never re-render
 * the sidebar's activity derivation or deploy lists.
 */
function SidebarGreetingLine(props: { readonly inferredFirstName: string | null }) {
  const gt = useGT();
  const savedName = useSyncExternalStore(
    subscribeUserDisplayName,
    readSavedUserDisplayName,
    () => null,
  );
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [returningFromIdle, setReturningFromIdle] = useState(false);
  const [hour, setHour] = useState(() => new Date().getHours());
  const hiddenAtRef = useRef<number | null>(null);
  const nameEditHandledRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs greeting hour and welcome-back state with wall clock and document visibility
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
      clockInterval = window.setInterval(() => {
        const nextHour = new Date().getHours();
        setHour((current) => (current === nextHour ? current : nextHour));
      }, 60_000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        stopClock();
        return;
      }
      const now = Date.now();
      const nextHour = new Date(now).getHours();
      setHour((current) => (current === nextHour ? current : nextHour));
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

  const effectiveFirstName = savedName !== null ? savedName || null : props.inferredFirstName;
  const greetingPeriod = resolveSidebarGreetingPeriod(hour, returningFromIdle);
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

  const startEditingName = () => {
    nameEditHandledRef.current = false;
    setNameDraft(savedName ?? effectiveFirstName ?? "");
    setEditingName(true);
  };
  const commitNameEdit = () => {
    nameEditHandledRef.current = true;
    writeSavedUserDisplayName(nameDraft);
    setEditingName(false);
  };
  const cancelNameEdit = () => {
    nameEditHandledRef.current = true;
    setEditingName(false);
  };

  if (editingName) {
    return (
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
            if (!nameEditHandledRef.current) commitNameEdit();
          }}
          className="w-full max-w-[160px] rounded-sm border border-border/80 bg-background px-1.5 py-0 font-serif text-[14px] leading-[18px] font-medium text-foreground outline-none focus:border-ring"
        />
      </div>
    );
  }

  return (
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
  );
}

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
 * Focused right Cue sidebar: Needs you (real decisions), Working (with checkout/queue
 * & subagents), Ready to deploy, Deploying, and optional Schedules. Completed threads
 * return only to the left sidebar.
 */
export function CueBrainView(props: CueBrainViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const allShells = useQuietThreadShells();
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
  const [respondingKey, setRespondingKey] = useState<string | null>(null);
  const [dismissedDeployKeys, setDismissedDeployKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const probedDeployStampRef = useRef<Map<string, string>>(new Map());
  const [dismissedScheduleKeys, setDismissedScheduleKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [scheduleReferenceNowMs] = useState(() => Date.now());
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);

  const settleThread = useOrchestrationCommand(
    threadEnvironment.settle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });

  const widgetOptions: ReadonlyArray<{
    readonly id: SidebarWidgetId;
    readonly label: string;
    readonly description: string;
  }> = [
    {
      id: "needsYou",
      label: gt`Needs you`,
      description: gt`Approvals, replies, plan reviews, and errors`,
    },
    {
      id: "working",
      label: gt`Working`,
      description: gt`Active threads, checkouts, and subagents`,
    },
    {
      id: "readyToDeploy",
      label: gt`Ready to deploy`,
      description: gt`Branches with undeployed commits`,
    },
    {
      id: "deploying",
      label: gt`Deploying`,
      description: gt`Active merges, builds, restarts, and failures`,
    },
    {
      id: "schedules",
      label: gt`Schedules`,
      description: gt`Recurring prompts and cron runs`,
    },
  ];

  const anyActivityWidgetEnabled =
    widgets.needsYou || widgets.working || widgets.readyToDeploy || widgets.deploying;
  const anyWidgetEnabled = anyActivityWidgetEnabled || widgets.schedules;

  const inferredFirstName = useMemo(() => {
    const paths: Array<string | null | undefined> = [];
    for (const config of serverConfigs.values()) paths.push(config.cwd);
    for (const project of projects) paths.push(project.workspaceRoot);
    return inferUserFirstName(paths);
  }, [projects, serverConfigs]);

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

  const studioThreadKeys = useMemo(
    () => collectStudioThreadKeys(projects, allShells),
    [projects, allShells],
  );

  const activity = useMemo(
    () => deriveRightSidebarActivity(allShells, undefined, studioThreadKeys),
    [allShells, studioThreadKeys],
  );

  const runningSchedules = useMemo(
    () =>
      widgets.schedules ? scheduledTasks.filter((task) => task.lastRunStatus === "running") : [],
    [scheduledTasks, widgets.schedules],
  );

  const failedSchedules = useMemo(() => {
    if (!widgets.schedules) return [];
    return scheduledTasks.filter((task) => {
      const dismissKey = `${task.id}:${task.lastRunAt ?? ""}`;
      if (dismissedScheduleKeys.has(dismissKey)) return false;
      const boundThread = task.threadId
        ? (shellByKey.get(`${props.environmentId}:${task.threadId}`) ?? null)
        : null;
      return isActionableFailedSchedule(task, boundThread, scheduleReferenceNowMs);
    });
  }, [
    dismissedScheduleKeys,
    props.environmentId,
    scheduleReferenceNowMs,
    scheduledTasks,
    shellByKey,
    widgets.schedules,
  ]);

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
    if (!widgets.readyToDeploy || !envAccess.canReadAgents) return [];
    const candidates: Array<{
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly updatedAt: string;
    }> = [];
    for (const shell of allShells) {
      if (shell.environmentId !== props.environmentId) continue;
      if (
        shell.archivedAt !== null ||
        shell.settledAt !== null ||
        shell.settledOverride === "settled"
      ) {
        continue;
      }
      if (isSubagentThread(shell)) continue;
      const key = `${shell.environmentId}:${shell.id}`;
      if (studioThreadKeys.has(key) || activity.workingThreadKeys.has(key)) continue;
      candidates.push({
        environmentId: shell.environmentId,
        threadId: shell.id,
        updatedAt: shell.updatedAt,
      });
    }
    candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return candidates.slice(0, MAX_DEPLOY_PROBE_THREADS);
  }, [
    activity.workingThreadKeys,
    allShells,
    envAccess.canReadAgents,
    props.environmentId,
    studioThreadKeys,
    widgets.readyToDeploy,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes unsettled threads' deploy status when threads update or a release finishes so Ready to deploy stays current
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
          const status = await client.releases.getDeployStatus({ threadId: candidate.threadId });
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
          // Stamp failed probes at this thread/release version so non-git folders don't re-probe infinitely.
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

  const readyDeployCandidates = useMemo(() => {
    const activeDeployThreadIds = new Set<string>();
    const activeDeployProjectIds = new Set<string>();
    for (const release of releases) {
      const jobStatus: string = release.status;
      if ((jobStatus === "running" || jobStatus === "queued") && release.kind === "deploy") {
        activeDeployThreadIds.add(release.threadId);
        if (release.projectId !== null) activeDeployProjectIds.add(release.projectId);
      }
    }

    return allDeployStatuses.flatMap((entry) => {
      if (entry.environmentId !== props.environmentId) return [];
      const threadKey = `${entry.environmentId}:${entry.threadId}`;
      if (studioThreadKeys.has(threadKey) || activity.workingThreadKeys.has(threadKey)) return [];
      const shell = shellByKey.get(threadKey);
      if (
        !shell ||
        shell.archivedAt !== null ||
        shell.settledAt !== null ||
        shell.settledOverride === "settled"
      ) {
        return [];
      }
      const deploying =
        activeDeployThreadIds.has(entry.threadId) ||
        (entry.status.projectId !== null && activeDeployProjectIds.has(entry.status.projectId));
      return [
        {
          ...entry,
          status: { ...entry.status, deploying },
          threadTitle: shell.title,
          updatedAt: shell.updatedAt,
          isWorktree: shell.worktreePath != null,
        },
      ];
    });
  }, [
    activity.workingThreadKeys,
    allDeployStatuses,
    props.environmentId,
    releases,
    shellByKey,
    studioThreadKeys,
  ]);

  const deployQueueSummary = useMemo(
    () =>
      summarizeDeployQueue({
        releases,
        readyCandidates: readyDeployCandidates,
        dismissedDeployKeys,
      }),
    [dismissedDeployKeys, readyDeployCandidates, releases],
  );

  const openThread = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    },
    [navigate],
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
      const saved = await readTasksWebClient(props.environmentId).releases.setProjectReleasePrefs({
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

  const needsYouTotal = activity.needsYou.length + failedSchedules.length;
  const workingTotal = activity.working.length + runningSchedules.length;
  const hasVisibleActivity =
    (widgets.needsYou && needsYouTotal > 0) ||
    (widgets.working && (workingTotal > 0 || activity.orphanSubagents.length > 0)) ||
    (widgets.readyToDeploy && deployQueueSummary.readyItems.length > 0) ||
    (widgets.deploying && deployQueueSummary.deployingCount > 0);

  const briefingParts: Array<{ readonly text: string; readonly emphasis?: "amber" | "info" }> = [];
  if (widgets.needsYou && needsYouTotal > 0) {
    briefingParts.push({
      text: gt`${{ count: needsYouTotal }} need you`,
      emphasis: "amber",
    });
  }
  if (widgets.working && workingTotal > 0) {
    briefingParts.push({
      text: gt`${{ count: workingTotal }} working`,
      emphasis: "info",
    });
  }
  if (widgets.deploying) {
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
  if (widgets.readyToDeploy && deployQueueSummary.readyItems.length > 0) {
    briefingParts.push({
      text: gt`${{ count: deployQueueSummary.readyItems.length }} ready to deploy`,
    });
  }
  if (briefingParts.length === 0) {
    briefingParts.push({
      text:
        widgets.schedules && activeScheduleCount > 0
          ? gt`All quiet · ${{ count: activeScheduleCount }} scheduled`
          : gt`All quiet`,
    });
  }

  const renderNeedsYouCard = (entry: NeedsYouThreadEntry) => {
    const { shell } = entry;
    const projectTitle = projectNameByKey.get(`${shell.environmentId}:${shell.projectId}`) ?? null;

    if (entry.kind === "approval") {
      const busy = respondingKey === entry.key;
      return (
        <div
          key={entry.key}
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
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
                <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
                <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                  {shell.title}
                </span>
              </div>
              {projectTitle ? (
                <span className="truncate pl-3.5 text-xs text-muted-foreground">
                  {projectTitle}
                </span>
              ) : null}
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
              {entry.requestId ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleApprovalDecision(entry.key, shell, entry.requestId!, "accept")
                    }
                    className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {gt`Approve`}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleApprovalDecision(entry.key, shell, entry.requestId!, "decline")
                    }
                    className="rounded-md border border-border bg-muted/60 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    {gt`Deny`}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => openThread(shell.environmentId, shell.id)}
                  className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                >
                  {gt`Open`}
                </button>
              )}
            </div>
          </div>
          {entry.snippet ? (
            <p className="truncate pl-3.5 text-[11px] text-muted-foreground">{entry.snippet}</p>
          ) : null}
        </div>
      );
    }

    if (entry.kind === "error") {
      return (
        <div
          key={entry.key}
          className="flex flex-col gap-1 rounded-lg border border-error/30 bg-error-surface/65 px-2.5 py-2 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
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
                <AlertCircleIcon className="size-3.5 shrink-0 text-error-foreground" />
                <span className="truncate text-[13px] leading-snug font-medium text-error-foreground">
                  {shell.title}
                </span>
              </div>
              {projectTitle ? (
                <span className="truncate pl-5.5 text-xs text-error-foreground/75">
                  {projectTitle}
                </span>
              ) : null}
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => openThread(shell.environmentId, shell.id)}
                className="rounded-md border border-error/30 bg-card/80 px-2 py-1 text-xs font-medium text-error-foreground transition-colors hover:bg-card"
              >
                {gt`Inspect`}
              </button>
              <button
                type="button"
                onClick={() =>
                  void settleThread({
                    environmentId: shell.environmentId,
                    input: { threadId: shell.id },
                  })
                }
                aria-label={gt`Settle ${{ title: shell.title }}`}
                className="rounded p-1 text-error-foreground/75 transition-colors hover:bg-error/15 hover:text-error-foreground"
              >
                <CheckIcon className="size-3.5" />
              </button>
            </div>
          </div>
          {entry.snippet ? (
            <p className="truncate pl-5.5 text-[11px] text-error-foreground/80">{entry.snippet}</p>
          ) : null}
        </div>
      );
    }

    const actionLabel = entry.kind === "user_input" ? gt`Reply` : gt`Review`;
    return (
      <div
        key={entry.key}
        className="flex flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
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
              <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                {shell.title}
              </span>
            </div>
            {projectTitle ? (
              <span className="truncate pl-3.5 text-xs text-muted-foreground">{projectTitle}</span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => openThread(shell.environmentId, shell.id)}
            className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            {actionLabel}
          </button>
        </div>
        {entry.snippet ? (
          <p className="truncate pl-3.5 text-[11px] text-muted-foreground">{entry.snippet}</p>
        ) : null}
      </div>
    );
  };

  const renderSubagentRow = (child: WorkingSubagentItem, fallbackThreadId: ThreadId | null) => (
    <div
      key={`sub:${child.key}`}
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
              parentRef: scopeThreadRef(props.environmentId, props.threadId),
            });
          } else if (fallbackThreadId) {
            openThread(child.environmentId, fallbackThreadId);
          }
        }}
        className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-0.5 text-left"
      >
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            child.tone === "waiting" ? "bg-amber-500" : "bg-info",
          )}
        />
        <SubagentProviderIcon
          environmentId={child.environmentId}
          providerInstanceId={child.providerInstanceId}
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
      {child.id || fallbackThreadId ? (
        <button
          type="button"
          aria-label={gt`Open ${{ title: child.title }} in full thread`}
          onClick={() => openThread(child.environmentId, child.id ?? fallbackThreadId!)}
          className="shrink-0 rounded p-1 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowUpRightIcon className="size-3" />
        </button>
      ) : null}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* Header */}
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/75 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <SidebarGreetingLine inferredFirstName={inferredFirstName} />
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

      {/* Focused activity widgets: Needs you, Working, Ready to deploy, Deploying */}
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
              {gt`All quiet. Approvals, active work, and deploys show here.`}
            </div>
          ) : null}

          {/* 1. Needs you */}
          {widgets.needsYou && needsYouTotal > 0 ? (
            <section aria-label={gt`Needs you`} className="flex shrink-0 flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-1.5 shrink-0 rounded-full bg-amber-500/85" />
                  <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                    {gt`Needs you`}
                  </span>
                </div>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {needsYouTotal}
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                {activity.needsYou.map(renderNeedsYouCard)}

                {failedSchedules.map((task) => {
                  const projectTitle =
                    projectNameByKey.get(`${props.environmentId}:${task.projectId}`) ?? null;
                  return (
                    <div
                      key={`sched-err:${task.id}`}
                      className="flex flex-col gap-1 rounded-lg border border-error/30 bg-error-surface/65 px-2.5 py-2 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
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
                          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <AlertCircleIcon className="size-3.5 shrink-0 text-error-foreground" />
                            <span className="truncate text-[13px] leading-snug font-medium text-error-foreground">
                              {task.title}
                            </span>
                          </div>
                          {projectTitle ? (
                            <span className="truncate pl-5.5 text-xs text-error-foreground/75">
                              {projectTitle}
                            </span>
                          ) : null}
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              void runScheduledTaskNow({
                                environmentId: props.environmentId,
                                input: { id: task.id },
                              }).then((result) => {
                                const nextThreadId =
                                  result._tag === "Success" ? result.value?.task.threadId : null;
                                if (nextThreadId) openThread(props.environmentId, nextThreadId);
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
                              const dismissKey = `${task.id}:${task.lastRunAt ?? ""}`;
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
                      {task.lastRunError ? (
                        <p className="truncate pl-5.5 text-[11px] text-error-foreground/80">
                          {task.lastRunError}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* 2. Working */}
          {widgets.working && (workingTotal > 0 || activity.orphanSubagents.length > 0) ? (
            <section aria-label={gt`Working`} className="flex shrink-0 flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-1.5">
                  <span className="size-1.5 shrink-0 rounded-full bg-info" />
                  <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
                    {gt`Working`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {activity.orphanSubagents.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setSubagentsExpanded((current) => !current)}
                      className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <span>
                        {activity.orphanSubagents.length === 1
                          ? gt`1 other subagent`
                          : gt`${{ count: activity.orphanSubagents.length }} other subagents`}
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

                {activity.working.map((item) => {
                  const { shell } = item;
                  const projectTitle = projectNameByKey.get(
                    `${shell.environmentId}:${shell.projectId}`,
                  );
                  const remoteTag = remoteMachineTag(shell.environmentId);
                  const isCurrent =
                    shell.environmentId === props.environmentId && shell.id === props.threadId;
                  const checkout =
                    item.checkoutLabel ?? (item.checkoutIsLocal ? gt`Local checkout` : null);
                  const stepLabel = item.waitingForTitle
                    ? gt`Waiting for ${{ step: item.waitingForTitle }}`
                    : (item.detail ??
                      (item.status === "thinking"
                        ? gt`Thinking…`
                        : item.status === "queued"
                          ? gt`Queued…`
                          : item.status === "waiting"
                            ? gt`Waiting on background work…`
                            : gt`Working…`));
                  const subagentCountLabel =
                    item.subagentCount === 1
                      ? gt`1 subagent`
                      : item.subagentCount > 1
                        ? gt`${{ count: item.subagentCount }} subagents`
                        : null;

                  return (
                    <div
                      key={item.key}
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
                                  item.tone === "waiting" ? "bg-amber-500" : "bg-info",
                                )}
                              />
                              <span className="truncate text-[13px] leading-snug font-medium text-foreground">
                                {shell.title}
                              </span>
                            </div>
                            {checkout ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <span className="flex max-w-[36%] min-w-0 items-center gap-1 text-[11px] text-muted-foreground" />
                                  }
                                >
                                  <GitBranchIcon className="size-3 shrink-0" />
                                  <span className="truncate">{checkout}</span>
                                </TooltipTrigger>
                                <TooltipPopup>
                                  {[shell.branch, shell.worktreePath].filter(Boolean).join(" · ")}
                                </TooltipPopup>
                              </Tooltip>
                            ) : null}
                            <ElapsedLabel startedAt={item.startedAt} />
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

                      {item.subagents.length > 0 ? (
                        <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5 pl-3.5">
                          {item.subagents.map((child) => renderSubagentRow(child, shell.id))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {subagentsExpanded && activity.orphanSubagents.length > 0 ? (
                  <div className="mt-0.5 flex flex-col gap-0.5 rounded-lg border border-border/60 bg-card/60 p-1.5">
                    {activity.orphanSubagents.map((child) => renderSubagentRow(child, null))}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* 3. Ready to deploy */}
          {widgets.readyToDeploy ? (
            <SidebarReadyToDeploySection
              items={deployQueueSummary.readyItems}
              onOpenThread={openThread}
              onDismissReadyDeploy={(key) => {
                setDismissedDeployKeys((current) => {
                  const next = new Set(current);
                  next.add(key);
                  return next;
                });
              }}
            />
          ) : null}

          {/* 4. Deploying */}
          {widgets.deploying ? (
            <SidebarDeployingSection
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
            />
          ) : null}
        </div>
      ) : null}

      {/* Optional Schedules widget (off by default) */}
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
