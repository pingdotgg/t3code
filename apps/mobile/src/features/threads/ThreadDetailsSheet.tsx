import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  deriveLatestContextWindowSnapshot,
  formatContextWindowTokens,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { findLatestTaskList, type TaskListPlan } from "@t3tools/client-runtime/state/models";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  threadIssueKeyOf,
  worstHostPressureLevel,
  type DiscoveredLocalServer,
  type EditorId,
  type HostPressureLevel,
  type ProjectScript,
  type ScheduledTask,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";
import { resolveThreadHttpQuotas } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import {
  CommonActions,
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { part, plural, select, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetPane } from "../../components/ui/SheetPane";
import { groupedListInsets } from "../../components/ui/listMetrics";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import {
  useProject,
  useSideChats,
  useThreadReportedModelSelection,
  useThreadShell,
} from "../../state/entities";
import { environmentPresentations, useEnvironmentPresentation } from "../../state/presentation";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { openSettings } from "../settings/settings-navigation";
import {
  buildTerminalMenuSessions,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import { AccountLimits, QuotaWindowLimits } from "../usage/UsageLimitsSection";
import {
  LinkedPullRequestRow,
  linkedPullRequestKey,
  useLinkedPullRequestLines,
} from "./LinkedPullRequestList";
import { statusSummary } from "./git/gitSheetComponents";
import {
  filterThreadDiscoveredServers,
  filterThreadScheduledTasks,
  hostResourcePercent,
  isAwaitingRequestedWorktree,
  resolveThreadDetailsEditorOptions,
  resolveThreadDetailsUsageAccounts,
} from "./thread-details-logic";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { useLinkedPullRequestActions } from "./useLinkedPullRequestActions";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

type ThreadDetailsSheetProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}> & {
  readonly presentation?: "sheet" | "inspector";
  readonly active?: boolean;
  readonly onOpenGit?: () => void;
  readonly onOpenFiles?: () => void;
};

type MetricTone = "error" | "warning" | null;

const EMPTY_VISIBLE_ITEMS_ATOM = Atom.make<ReadonlyArray<never>>(Object.freeze([])).pipe(
  Atom.withLabel("mobile-thread-details-visible-items:empty"),
);

const TASKS_COLLAPSED_LIMIT = 5;

function scriptRowIcon(icon: ProjectScript["icon"]): AppSymbolName {
  switch (icon) {
    case "build":
    case "configure":
      return "wrench.and.screwdriver";
    case "test":
      return "checkmark.circle";
    case "lint":
      return "list.number";
    case "debug":
      return "exclamationmark.triangle";
    default:
      return "terminal";
  }
}

function pressureTone(level: HostPressureLevel | undefined): MetricTone {
  if (level === "severe") return "error";
  if (level === "elevated") return "warning";
  return null;
}

function MeterBarRow(props: {
  readonly label: string;
  readonly value: string;
  readonly percent: number | null;
  readonly tone?: MetricTone;
  readonly detail?: string;
  readonly first?: boolean;
}) {
  const clamped = props.percent === null ? null : Math.max(0, Math.min(100, props.percent));
  const fillClass =
    props.tone === "error"
      ? "bg-danger-foreground"
      : props.tone === "warning"
        ? "bg-warning-foreground"
        : "bg-foreground";
  return (
    <View
      className={cn("gap-1.5 px-4 py-3", props.first !== true && "border-t border-border-subtle")}
    >
      <View className="flex-row items-baseline justify-between gap-3">
        <Text textRole="footnote" className="text-foreground-muted">
          {props.label}
        </Text>
        <Text
          textRole="footnote"
          className={cn(
            "font-t3-medium tabular-nums",
            props.tone === "error"
              ? "text-danger-foreground"
              : props.tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground",
          )}
        >
          {props.value}
        </Text>
      </View>
      {clamped !== null ? (
        <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
          <View className={cn("h-full rounded-full", fillClass)} style={{ flex: clamped }} />
          <View style={{ flex: 100 - clamped }} />
        </View>
      ) : null}
      {props.detail ? (
        <Text textRole="caption" className="text-foreground-muted">
          {props.detail}
        </Text>
      ) : null}
    </View>
  );
}

function ThreadDetailsServersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly active: boolean;
  readonly onOpenUrl: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canOpen = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  const canStop = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(props.environmentId),
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const supportsStop = serverConfig?.environment.capabilities.localServerStop === true;
  const discoveredQuery = useEnvironmentQuery(
    props.active
      ? previewEnvironment.discoveredServers({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, { reportFailure: false });
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const servers = filterThreadDiscoveredServers(
    discoveredQuery.data?.servers ?? [],
    props.threadId,
  );
  if (servers.length === 0) return null;

  const handleStop = async (server: DiscoveredLocalServer) => {
    if (server.pid === null || !canStop || !supportsStop || stoppingKey !== null) return;
    const key = `${server.pid}:${server.port}`;
    setStoppingKey(key);
    const result = await stopServer({
      environmentId: props.environmentId,
      input: { pid: server.pid, port: server.port },
    });
    setStoppingKey(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not stop server`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
  };

  return (
    <ListSection title={gt({ context: "thread details item: running dev servers" })`Servers`}>
      {servers.map((server, index) => {
        const key = `${server.pid ?? "none"}:${server.port}`;
        const stopping = stoppingKey === key;
        const label = server.processName
          ? `${server.processName} :${server.port}`
          : `:${server.port}`;
        return (
          <View
            key={key}
            className={cn(index > 0 && "border-t border-border-subtle", "flex-row items-center")}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Open ${{ label }}`}
              disabled={!canOpen}
              onPress={() => props.onOpenUrl(server.url)}
              className="min-w-0 flex-1 active:opacity-70"
            >
              <ListRowLayout
                icon="server.rack"
                label={label}
                description={server.url}
                disabled={!canOpen}
              />
            </Pressable>
            {canStop && supportsStop && server.pid !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Stop ${{ label }}`}
                disabled={stoppingKey !== null}
                onPress={() => void handleStop(server)}
                hitSlop={8}
                className={cn(
                  "me-3 size-9 items-center justify-center rounded-full bg-subtle active:opacity-70",
                  stoppingKey !== null && !stopping && "opacity-40",
                )}
              >
                {stopping ? (
                  <AppActivityIndicator size={14} colorClassName="accent-foreground-muted" />
                ) : (
                  <SymbolView
                    name="stop.fill"
                    size={12}
                    tintColorClassName="accent-danger-foreground"
                    type="monochrome"
                  />
                )}
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </ListSection>
  );
}

function ThreadDetailsTasksSection(props: { readonly plan: TaskListPlan }) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const done = props.plan.steps.filter((step) => step.status === "completed").length;
  const total = props.plan.steps.length;
  const collapsible = total > TASKS_COLLAPSED_LIMIT;
  const visibleSteps =
    expanded || !collapsible ? props.plan.steps : props.plan.steps.slice(0, TASKS_COLLAPSED_LIMIT);

  return (
    <ListSection
      title={gt`Tasks`}
      trailing={
        <Text
          textRole="footnote"
          className="px-2 font-t3-medium tabular-nums text-foreground-muted"
        >
          {done}/{total}
        </Text>
      }
    >
      {visibleSteps.map((step, index) => {
        const iconName =
          step.status === "completed"
            ? "checkmark.circle.fill"
            : step.status === "running"
              ? "circle.inset.filled"
              : "circle.dashed";
        const iconTint =
          step.status === "completed"
            ? "accent-success-foreground"
            : step.status === "running"
              ? "accent-primary-text"
              : "accent-icon-subtle";
        const duration =
          step.durationMs != null && step.durationMs > 0
            ? formatDuration(step.durationMs, m)
            : undefined;
        return (
          <View
            key={step.id}
            className={cn(
              "flex-row items-start gap-3 px-4 py-3",
              index > 0 && "border-t border-border-subtle",
            )}
          >
            <View className="mt-0.5 size-5 items-center justify-center">
              <SymbolView
                name={iconName}
                size={16}
                tintColorClassName={iconTint}
                type="monochrome"
              />
            </View>
            <Text
              textRole="footnote"
              className={cn(
                "min-w-0 flex-1",
                step.status === "completed"
                  ? "text-foreground-muted line-through"
                  : "text-foreground",
              )}
            >
              {step.text}
            </Text>
            {duration ? (
              <Text textRole="caption" className="shrink-0 tabular-nums text-foreground-muted">
                {duration}
              </Text>
            ) : null}
          </View>
        );
      })}
      {collapsible ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon={expanded ? "chevron.up" : "chevron.down"}
            label={
              expanded
                ? gt`Show fewer tasks`
                : gt`${plural(
                    { count: total - TASKS_COLLAPSED_LIMIT },
                    {
                      one: part`Show ${{ count: total - TASKS_COLLAPSED_LIMIT }} more task`,
                      other: part`Show ${{ count: total - TASKS_COLLAPSED_LIMIT }} more tasks`,
                    },
                  )}`
            }
            onPress={() => setExpanded((current) => !current)}
          />
        </View>
      ) : null}
    </ListSection>
  );
}

function ThreadDetailsAutomationsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly active: boolean;
  readonly onManageAll: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    props.active
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    reportFailure: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const tasks = filterThreadScheduledTasks(tasksQuery.data?.tasks ?? [], props.threadId);
  if (tasks.length === 0) return null;

  const toggleTask = async (task: ScheduledTask, enabled: boolean) => {
    if (!canToggle || busyId !== null) return;
    setBusyId(task.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusyId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update automation`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
  };

  return (
    <ListSection title={gt`Automations`}>
      {tasks.map((task, index) => {
        const statusLabel =
          task.blockedByPolicy !== undefined
            ? task.blockedByPolicy
            : !task.enabled
              ? gt({ context: "automation state" })`Paused`
              : task.lastRunStatus === "running"
                ? gt`Running`
                : task.lastRunStatus === "failed"
                  ? gt`Last run failed`
                  : gt`Active`;
        return (
          <View key={task.id} className={cn(index > 0 && "border-t border-border-subtle")}>
            <ListToggleRow
              icon="calendar.badge.clock"
              label={task.title}
              description={statusLabel}
              value={task.enabled}
              disabled={!canToggle || busyId !== null}
              onValueChange={(value) => void toggleTask(task, value)}
            />
          </View>
        );
      })}
      <View className="border-t border-border-subtle">
        <ListRow
          icon="slider.horizontal.3"
          label={gt`Manage scheduled tasks`}
          onPress={props.onManageAll}
        />
      </View>
    </ListSection>
  );
}

function ThreadDetailsMachineLoadSection(props: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
}) {
  const gt = useGT();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(props.environmentId)?.connection.phase === "connected",
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const resourcesQuery = useEnvironmentQuery(
    props.active && connected
      ? serverEnvironment.liveHostResources({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sample = resourcesQuery.data;
  if (!props.active || !connected || sample === null) return null;

  const pressure = serverConfig?.hostPressure;
  const usedMemory = Math.max(0, sample.totalMemoryBytes - sample.availableMemoryBytes);
  const diskFree = sample.diskFreeBytes ?? null;
  const diskTotal = sample.diskTotalBytes ?? null;
  const cpuTone =
    pressure === undefined
      ? null
      : pressureTone(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  const cpuPercent =
    sample.cpuUtilization === null ? null : hostResourcePercent(sample.cpuUtilization);
  const memoryPercent =
    sample.totalMemoryBytes > 0 ? hostResourcePercent(usedMemory / sample.totalMemoryBytes) : null;
  const diskPercent =
    diskFree !== null && diskTotal !== null && diskTotal > 0
      ? hostResourcePercent((diskTotal - diskFree) / diskTotal)
      : null;

  return (
    <ListSection
      title={gt({ context: "thread details item: CPU, memory and disk use" })`Machine load`}
    >
      <MeterBarRow
        first
        label={gt({ context: "machine load row label" })`CPU`}
        value={cpuPercent === null ? gt`Unavailable` : `${cpuPercent}%`}
        percent={cpuPercent}
        tone={cpuTone}
        detail={gt`${plural(
          { count: sample.cpuCount },
          {
            one: part`${{ count: sample.cpuCount }} CPU`,
            other: part`${{ count: sample.cpuCount }} CPUs`,
          },
        )}`}
      />
      <MeterBarRow
        label={gt({ context: "machine load row label" })`Memory`}
        value={`${formatBytes(usedMemory)} / ${formatBytes(sample.totalMemoryBytes)}`}
        percent={memoryPercent}
        tone={pressureTone(pressure?.memory)}
        detail={gt`${{ available: formatBytes(sample.availableMemoryBytes) }} available`}
      />
      {diskFree !== null && diskTotal !== null && diskTotal > 0 ? (
        <MeterBarRow
          label={gt({ context: "machine load row label" })`Disk`}
          value={gt`${{ free: formatBytes(diskFree) }} free`}
          percent={diskPercent}
          tone={pressureTone(pressure?.disk)}
        />
      ) : null}
    </ListSection>
  );
}

export function ThreadDetailsSheet(props: ThreadDetailsSheetProps) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { environmentId, threadId } = props.route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when the route link names a blank environment or thread
  useEffect(() => {
    if (isBlankLink) navigation.goBack();
  }, [isBlankLink, navigation]);
  if (isBlankLink) return null;
  return <ThreadDetailsSheetContent {...props} active={props.active ?? focused} />;
}

function ThreadDetailsSheetContent(props: ThreadDetailsSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const presentation = props.presentation ?? "sheet";
  const isInspector = presentation === "inspector";
  const active = props.active ?? true;
  const now = useNowMinuteMs(active);
  const closeInspectorSheet = use(InspectorSheetContext);
  const presentRoute = (present: () => void) =>
    closeInspectorSheet ? closeInspectorSheet(present) : present();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const threadRef = scopeThreadRef(environmentId, threadId);

  const {
    selectedThread,
    selectedThreadCreation,
    selectedThreadProject,
    selectedEnvironmentConnection,
    selectedEnvironmentRuntime,
  } = useThreadSelection();
  const matchingThreadCreation =
    selectedThreadCreation !== null &&
    selectedThreadCreation.message.environmentId === environmentId &&
    selectedThreadCreation.message.threadId === threadId
      ? selectedThreadCreation
      : null;
  const threadShell =
    useThreadShell(threadRef) ??
    (selectedThread !== null &&
    selectedThread.environmentId === environmentId &&
    selectedThread.id === threadId
      ? selectedThread
      : null);
  const project =
    useProject(threadShell ? scopeProjectRef(environmentId, threadShell.projectId) : null) ??
    selectedThreadProject;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const threadStructure = useQuietThreadStructure(threadRef);
  const projection = threadStructure?.projection ?? null;
  const visibleTurnItems = useAtomValue(
    threadShell !== null
      ? environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef)
      : EMPTY_VISIBLE_ITEMS_ATOM,
  );
  const environmentThreads = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(environmentId),
  );
  const sideChats = useSideChats(threadRef);
  const reportedModelSelection = useThreadReportedModelSelection(threadRef);

  const { selectedThreadCwd, selectedThreadWorktreePath } = useSelectedThreadWorktree();
  const threadCwd = selectedThreadCwd;
  const threadWorktreePath = selectedThreadWorktreePath;

  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canReadTerminal = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const openLocalPreview = useOpenLocalPreview();
  const openLinkedThread = useOpenLinkedThread();
  const openInspector = useOpenThreadInspector();
  const openPullRequest = useOpenPullRequest({
    replace: presentation === "sheet",
    context: threadShell ?? undefined,
  });
  const handleOpenPullRequest = (url: string): Promise<boolean> => {
    if (!closeInspectorSheet) return openPullRequest(url);
    return new Promise((resolve) => {
      presentRoute(() => {
        void openPullRequest(url).then(resolve, () => resolve(false));
      });
    });
  };

  const gitStatus = useEnvironmentQuery(
    threadShell !== null && threadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: threadCwd } })
      : null,
  );
  const linkedPrLines = useLinkedPullRequestLines(threadShell, selectedEnvironmentRuntime);
  const linkedPrActions = useLinkedPullRequestActions({
    thread: threadShell,
    project,
    runtime: selectedEnvironmentRuntime,
  });
  const { sessions: knownTerminalSessions } = useKnownTerminalSessions({
    environmentId,
    threadId,
  });
  const terminalMenuSessions = buildTerminalMenuSessions(
    {
      knownSessions: knownTerminalSessions ?? [],
      workspaceRoot: project?.workspaceRoot ?? null,
    },
    m,
  );

  const offersGit =
    threadCwd !== null &&
    serverConfig != null &&
    project !== null &&
    !isScratchProject(project, serverConfig.scratchWorkspaceRoot);
  const isRepo = gitStatus.data?.isRepo ?? false;
  const trackedRepositoryCount = isRepo ? 0 : (project?.trackedFolders?.length ?? 0);
  const canReviewChanges = isRepo || trackedRepositoryCount > 0;
  const currentBranchLabel =
    gitStatus.data === null
      ? (threadShell?.branch ??
        (trackedRepositoryCount > 0
          ? (project?.title ?? gt`Repositories`)
          : (project?.title ?? gt`Source control`)))
      : !gitStatus.data.isRepo
        ? trackedRepositoryCount > 0
          ? ((threadWorktreePath !== null ? threadShell?.branch : null) ??
            project?.title ??
            gt`Repositories`)
          : (project?.title ?? gt`Source control`)
        : (gitStatus.data.refName ?? threadShell?.branch ?? gt`Detached HEAD`);
  const gitStatusText =
    !isRepo && trackedRepositoryCount > 0 && gitStatus.data !== null
      ? gt`${plural(
          { count: trackedRepositoryCount },
          {
            one: part`${{ count: trackedRepositoryCount }} repository`,
            other: part`${{ count: trackedRepositoryCount }} repositories`,
          },
        )}`
      : statusSummary(gitStatus.data, m);
  const linkedIssues: ReadonlyArray<ThreadIssueLink> = threadShell?.issues ?? [];
  const projectScripts = project
    ? resolveProjectScripts(serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS, project)
    : [];
  const preferredWorktreePath = resolvePreferredThreadWorktreePath({
    threadShellWorktreePath: threadShell?.worktreePath ?? null,
    threadDetailWorktreePath: projection?.thread.worktreePath ?? null,
  });
  const awaitingRequestedWorktree = isAwaitingRequestedWorktree({
    worktreePath: preferredWorktreePath,
    pendingCreationWorkspaceMode: matchingThreadCreation?.message.creation?.workspaceMode ?? null,
    projection,
  });
  const editorOptions =
    threadCwd !== null && !awaitingRequestedWorktree && canOperateThread && serverConfig
      ? resolveThreadDetailsEditorOptions(serverConfig.availableEditors)
      : [];

  const taskList = findLatestTaskList(projection);
  const activeProviderThread = projection?.providerThreads.find(
    (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
  );
  const liveTokenUsage = latestProviderTurnTokenUsage(
    projection?.providerTurns ?? [],
    projection,
    activeProviderThread,
  );
  const contextWindow = deriveLatestContextWindowSnapshot(
    visibleTurnItems,
    liveTokenUsage,
    activeProviderThread,
  );

  const activeProviderInstanceId =
    reportedModelSelection?.instanceId ?? threadShell?.modelSelection.instanceId ?? null;
  const activeModelId = reportedModelSelection?.model ?? threadShell?.modelSelection.model ?? null;
  const selectedProvider =
    serverConfig?.providers.find((provider) => provider.instanceId === activeProviderInstanceId) ??
    null;
  const usageAccounts = serverConfig
    ? resolveThreadDetailsUsageAccounts(
        activeProviderInstanceId,
        activeModelId,
        serverConfig.providers,
        serverConfig.usageLimitSources ?? [],
        now,
      )
    : [];
  const httpQuotas = serverConfig
    ? resolveThreadHttpQuotas(activeProviderInstanceId, serverConfig.usageLimitSources ?? [])
    : [];
  const visibleUsageAccounts =
    httpQuotas.length > 0
      ? usageAccounts.filter((account) => limitsNotice(account.limits) === null)
      : usageAccounts;

  const relationshipGraph = deriveThreadRelationshipGraph({
    threads: environmentThreads,
    projection,
  });
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const lineageRows = orderWebThreadLineageRows({
    graph: relationshipGraph,
    rows: immediateThreadRelationships(relationshipGraph, threadId),
    currentThreadId: threadId,
    mergeTargetThreadId,
  }).filter(
    (row) =>
      isParentThreadRelationship(row.edge, threadId) ||
      relationshipGraph.nodes.get(row.threadId)?.thread?.lineage.sideChat !== true,
  );
  const delegatedFrom = threadShell?.delegatedFrom ?? null;
  const delegatedFromShell = useThreadShell(
    delegatedFrom ? scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId) : null,
  );
  const { presentation: delegatedFromEnvironment } = useEnvironmentPresentation(
    delegatedFrom?.environmentId ?? null,
  );
  const canOpenDelegatedFrom =
    delegatedFrom !== null &&
    delegatedFromEnvironment !== null &&
    delegatedFromEnvironment.entry.enabled &&
    delegatedFromEnvironment.connection.phase === "connected";

  const handleOpenInEditor = async (editorId: EditorId, editorLabel: string) => {
    if (
      !threadCwd ||
      awaitingRequestedWorktree ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    const result = await openInEditor({
      environmentId,
      input: { cwd: threadCwd, editor: editorId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Open in ${{ editor: editorLabel }}`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not open editor.`,
      );
    }
  };

  const canRunProjectScript =
    threadShell !== null &&
    Boolean(project?.workspaceRoot) &&
    canOperateTerminal &&
    !awaitingRequestedWorktree;

  const handleRunProjectScript = (script: ProjectScript) => {
    if (
      !threadShell ||
      !project?.workspaceRoot ||
      awaitingRequestedWorktree ||
      !readEnvironmentScope(environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }
    const targetTerminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
      hasRunningTerminal: terminalMenuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const cwd = projectScriptCwd({
      project: { cwd: project.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    const env = projectScriptRuntimeEnv({
      project: { cwd: project.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    stagePendingTerminalLaunch({
      target: { environmentId, threadId, terminalId: targetTerminalId },
      launch: {
        cwd,
        worktreePath: preferredWorktreePath,
        env,
        initialInput: projectScriptTerminalInput(script.command),
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });
    handleOpenTerminal(targetTerminalId);
  };

  const handleOpenTerminal = (terminalId?: string) => {
    const params = {
      environmentId: String(environmentId),
      threadId: String(threadId),
      ...(terminalId === undefined ? {} : { terminalId }),
    };
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("ThreadTerminal", params));
    } else {
      presentRoute(() => navigation.navigate("ThreadTerminal", params));
    }
  };

  const handleOpenIssue = (link: ThreadIssueLink) => {
    if (serverConfig?.environment.capabilities.issues === true) {
      const params = {
        environmentId: String(environmentId),
        projectId: String(link.projectId),
        tracker: String(link.tracker),
        host: link.host,
        scope: link.scope,
        issueKey: link.key,
      };
      if (presentation === "sheet") {
        navigation.dispatch(StackActions.replace("Issue", params));
      } else {
        presentRoute(() => navigation.dispatch(StackActions.push("Issue", params)));
      }
      return;
    }
    void tryOpenExternalUrl(link.url);
  };

  const handleOpenGit = () => {
    if (props.onOpenGit) {
      props.onOpenGit();
      return;
    }
    const params = {
      environmentId: String(environmentId),
      threadId: String(threadId),
    };
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("GitOverview", params));
    } else {
      presentRoute(() => navigation.navigate("GitOverview", params));
    }
  };

  const handleOpenFiles = () => {
    if (props.onOpenFiles) {
      props.onOpenFiles();
      return;
    }
    const params = {
      environmentId: String(environmentId),
      threadId: String(threadId),
    };
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("ThreadFiles", params));
    } else {
      presentRoute(() => navigation.navigate("ThreadFiles", params));
    }
  };

  const handleOpenReview = () => {
    const params = { environmentId, threadId };
    if (presentation === "sheet") {
      navigation.dispatch(StackActions.replace("ThreadReview", params));
    } else {
      presentRoute(() => navigation.dispatch(CommonActions.navigate("ThreadReview", params)));
    }
  };

  const handleOpenLocalPreview = (url: string) => {
    const source = {
      environmentId: String(environmentId),
      threadId: String(threadId),
    };
    if (presentation === "sheet") {
      if (openInspector(source, { type: "localPreview", ...source, url })) return;
      navigation.dispatch(
        StackActions.replace("ThreadLocalPreview", {
          environmentId: source.environmentId,
          url,
        }),
      );
      return;
    }
    presentRoute(() => openLocalPreview(source, url));
  };

  const handleOpenThreadTarget = (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => {
    if (presentation === "sheet") {
      if (
        openInspector(
          { environmentId: String(environmentId), threadId: String(threadId) },
          {
            type: "thread",
            environmentId: String(target.environmentId),
            threadId: String(target.threadId),
          },
        )
      ) {
        return;
      }
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: String(target.environmentId),
          threadId: String(target.threadId),
        }),
      );
      return;
    }
    presentRoute(() => openLinkedThread(target));
  };

  const environmentLabel =
    selectedEnvironmentConnection?.environmentLabel ??
    serverConfig?.environment.label ??
    String(environmentId);
  const subtitle = [project?.title, environmentLabel].filter(Boolean).join(" · ");
  const hasLineageOrSideChats =
    delegatedFrom !== null || lineageRows.length > 0 || sideChats.length > 0;
  const changedFilesCount = gitStatus.data?.workingTree.files.length ?? 0;

  const content = (
    <NativeScrollView
      alwaysBounceVertical
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        ...groupedListInsets(isInspector),
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 18) + 18,
      }}
      showsVerticalScrollIndicator={false}
    >
      <ListSection title={gt`Workspace`}>
        <ListRowLayout
          icon="server.rack"
          label={environmentLabel}
          description={project?.title}
          detail={threadWorktreePath ? gt`Worktree` : undefined}
        />
        {threadCwd ? (
          <View className="border-t border-border-subtle px-4 py-3">
            <Text selectable textRole="footnote" className="font-mono text-foreground-muted">
              {threadCwd}
            </Text>
          </View>
        ) : null}
        {threadCwd ? (
          <View className="border-t border-border-subtle">
            <ListRow
              icon="folder.fill"
              label={gt`Files`}
              description={gt`Browse workspace files`}
              onPress={handleOpenFiles}
            />
          </View>
        ) : null}
        {project?.workspaceRoot && (canReadTerminal || canOperateTerminal) ? (
          <View className="border-t border-border-subtle">
            <ListRow
              icon="terminal"
              label={gt`Terminal`}
              description={
                terminalMenuSessions.length > 0
                  ? gt`${plural(
                      { count: terminalMenuSessions.length },
                      {
                        one: part`${{ count: terminalMenuSessions.length }} open session`,
                        other: part`${{ count: terminalMenuSessions.length }} open sessions`,
                      },
                    )}`
                  : gt`Open a shell for this thread`
              }
              onPress={() => handleOpenTerminal()}
            />
          </View>
        ) : null}
        {editorOptions.map((editor) => (
          <View key={editor.id} className="border-t border-border-subtle">
            <ListActionRow
              icon="desktopcomputer"
              label={gt`Open in ${{ editor: editor.label }}`}
              onPress={() => void handleOpenInEditor(editor.id, editor.label)}
            />
          </View>
        ))}
      </ListSection>

      {offersGit ||
      linkedPrLines.length > 0 ||
      linkedPrActions.canLink ||
      linkedIssues.length > 0 ? (
        <ListSection title={gt`Source control`}>
          {offersGit ? (
            <>
              <ListRow
                icon="point.topleft.down.curvedto.point.bottomright.up"
                label={currentBranchLabel}
                description={gitStatusText}
                onPress={handleOpenGit}
              />
              {canReviewChanges ? (
                <View className="border-t border-border-subtle">
                  <ListRow
                    icon="text.bubble"
                    label={gt`Review changes`}
                    description={
                      changedFilesCount > 0
                        ? gt`${plural(
                            { count: changedFilesCount },
                            {
                              one: part`${{ count: changedFilesCount }} file changed`,
                              other: part`${{ count: changedFilesCount }} files changed`,
                            },
                          )}`
                        : gt`Inspect changes and turn diffs`
                    }
                    onPress={handleOpenReview}
                  />
                </View>
              ) : null}
            </>
          ) : null}
          {linkedPrLines.map((line, index) => (
            <View
              key={linkedPullRequestKey(line)}
              className={cn((offersGit || index > 0) && "border-t border-border-subtle")}
            >
              <LinkedPullRequestRow
                line={line}
                separator={false}
                surfaceClassName="text-grouped-card"
                openPullRequest={handleOpenPullRequest}
                actions={linkedPrActions}
              />
            </View>
          ))}
          {linkedPrActions.canLink ? (
            <View
              className={cn(
                (offersGit || linkedPrLines.length > 0) && "border-t border-border-subtle",
              )}
            >
              <ListRow
                icon="link"
                label={gt`${select(
                  { term: changeRequestTermKind(linkedPrActions.terminology) },
                  {
                    mr: "Link merge request",
                    cr: "Link change request",
                    other: "Link pull request",
                  },
                )}`}
                onPress={linkedPrActions.promptLink}
              />
            </View>
          ) : null}
          {linkedIssues.map((link, index) => (
            <View
              key={threadIssueKeyOf(link)}
              className={cn(
                (offersGit || linkedPrLines.length > 0 || linkedPrActions.canLink || index > 0) &&
                  "border-t border-border-subtle",
              )}
            >
              <ListRow
                icon="git.issue"
                label={link.title}
                detail={link.displayKey}
                onPress={() => handleOpenIssue(link)}
              />
            </View>
          ))}
        </ListSection>
      ) : null}

      {projectScripts.length > 0 ? (
        <ListSection title={gt`Project scripts`}>
          {projectScripts.map((script, index) => (
            <View key={script.id} className={cn(index > 0 && "border-t border-border-subtle")}>
              <ListActionRow
                icon={scriptRowIcon(script.icon)}
                label={projectScriptMenuLabel(script, m)}
                description={script.command}
                disabled={!canRunProjectScript}
                onPress={() => handleRunProjectScript(script)}
              />
            </View>
          ))}
        </ListSection>
      ) : null}

      <ThreadDetailsServersSection
        environmentId={environmentId}
        threadId={threadId}
        active={active}
        onOpenUrl={handleOpenLocalPreview}
      />

      {taskList !== null ? <ThreadDetailsTasksSection plan={taskList} /> : null}

      {hasLineageOrSideChats ? (
        <ListSection title={gt`Lineage & side chats`}>
          {delegatedFrom !== null ? (
            canOpenDelegatedFrom ? (
              <ListRow
                icon="arrow.turn.left.up"
                label={delegatedFromShell?.title ?? delegatedFrom.title}
                description={gt`Parent thread`}
                onPress={() =>
                  handleOpenThreadTarget({
                    environmentId: delegatedFrom.environmentId,
                    threadId: delegatedFrom.threadId,
                  })
                }
              />
            ) : (
              <ListRowLayout
                icon="arrow.turn.left.up"
                label={delegatedFromShell?.title ?? delegatedFrom.title}
                description={gt`Parent thread`}
              />
            )
          ) : null}
          {lineageRows.map((row, index) => {
            const node = relationshipGraph.nodes.get(row.threadId);
            const isParent = isParentThreadRelationship(row.edge, threadId);
            const roleLabel = isParent
              ? gt`Parent thread`
              : row.edge.kind === "fork"
                ? gt({ context: "thread relationship kind" })`Fork`
                : row.edge.kind === "subagent"
                  ? gt`Subagent`
                  : gt`Related thread`;
            return (
              <View
                key={`${row.edge.kind}:${row.threadId}`}
                className={cn(
                  (delegatedFrom !== null || index > 0) && "border-t border-border-subtle",
                )}
              >
                <ListRow
                  icon={
                    isParent
                      ? "arrow.turn.left.up"
                      : row.edge.kind === "subagent"
                        ? "robot"
                        : "arrow.triangle.branch"
                  }
                  label={node?.thread?.title ?? gt`Thread`}
                  description={roleLabel}
                  onPress={() =>
                    handleOpenThreadTarget({
                      environmentId,
                      threadId: row.threadId,
                    })
                  }
                />
              </View>
            );
          })}
          {sideChats.map((sideChat, index) => (
            <View
              key={sideChat.id}
              className={cn(
                (delegatedFrom !== null || lineageRows.length > 0 || index > 0) &&
                  "border-t border-border-subtle",
              )}
            >
              <ListRow
                icon="bubble.left.and.bubble.right"
                label={sideChat.title}
                description={gt`Side chat`}
                onPress={() =>
                  handleOpenThreadTarget({
                    environmentId,
                    threadId: sideChat.id,
                  })
                }
              />
            </View>
          ))}
        </ListSection>
      ) : null}

      <ThreadDetailsAutomationsSection
        environmentId={environmentId}
        threadId={threadId}
        active={active}
        onManageAll={() => presentRoute(() => openSettings(navigation, "SettingsScheduledTasks"))}
      />

      {contextWindow !== null ? (
        <ListSection title={gt`Context window`}>
          <MeterBarRow
            first
            label={gt`Used`}
            value={
              contextWindow.maxTokens != null
                ? `${formatContextWindowTokens(contextWindow.usedTokens, formattingLocale)} / ${formatContextWindowTokens(contextWindow.maxTokens, formattingLocale)}`
                : formatContextWindowTokens(contextWindow.usedTokens, formattingLocale)
            }
            percent={
              contextWindow.usedPercentage !== null
                ? Math.round(contextWindow.usedPercentage)
                : null
            }
            tone={
              contextWindow.usedPercentage === null
                ? null
                : contextWindow.usedPercentage >= 95
                  ? "error"
                  : contextWindow.usedPercentage >= 80
                    ? "warning"
                    : null
            }
            detail={
              contextWindow.usedPercentage !== null
                ? gt`${{ percent: Math.round(contextWindow.usedPercentage) }}% of context window`
                : undefined
            }
          />
        </ListSection>
      ) : null}

      {visibleUsageAccounts.length > 0 || httpQuotas.length > 0 ? (
        <ListSection title={gt`Usage limits`}>
          {visibleUsageAccounts.map((account, index) => (
            <AccountLimits
              key={account.id}
              dense
              first={index === 0}
              driver={account.driver}
              accentColor={account.accentColor}
              label={providerClients.get(account.driver)?.label ?? account.driver}
              instanceLabel={
                account.instanceId
                  ? account.displayName?.trim() ||
                    (String(account.instanceId) !== String(account.driver)
                      ? account.instanceId
                      : (providerClients.get(account.driver)?.label ?? account.driver))
                  : account.label
              }
              detail={account.plan}
              limits={account.limits}
              now={now}
            />
          ))}
          {httpQuotas.map((quota, index) => (
            <QuotaWindowLimits
              key={quota.key}
              dense
              first={visibleUsageAccounts.length === 0 && index === 0}
              driver={selectedProvider?.driver}
              accentColor={selectedProvider?.accentColor}
              accountLabel={quota.accountLabel}
              window={quota.window}
              now={now}
            />
          ))}
          <View className="border-t border-border-subtle">
            <ListRow
              icon="chart.bar.xaxis"
              label={gt`All usage limits`}
              onPress={() => presentRoute(() => openSettings(navigation, "SettingsUsage"))}
            />
          </View>
        </ListSection>
      ) : null}

      <ThreadDetailsMachineLoadSection environmentId={environmentId} active={active} />
    </NativeScrollView>
  );

  return (
    <SheetPane surface={isInspector ? "screen" : "sheet"}>
      <AppBar
        title={gt`Thread details`}
        subtitle={subtitle || undefined}
        hideBottomBorder={!isInspector}
        onClose={isInspector ? undefined : () => navigation.goBack()}
      />
      <ScreenContent insetHorizontal={isInspector ? true : undefined}>{content}</ScreenContent>
    </SheetPane>
  );
}
