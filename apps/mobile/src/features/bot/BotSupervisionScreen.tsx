import { useAtomValue } from "@effect/atom-react";
import {
  BOT_SUPERVISION_LANE_ERROR_LABEL,
  BOT_SUPERVISION_VIEWS,
  hasBotSupervisionLaneError,
  reconcileBotRouterOverviewWithShells,
  type BotSupervisionView,
} from "@t3tools/client-runtime/bot-inbox";
import {
  botLedgerItemDisplayStatus,
  partitionBotLedgerItems,
  type BotLedgerDelivery,
  type BotLedgerDisplayStatus,
} from "@t3tools/client-runtime/bot-ledger";
import { canManageMeituanRelease } from "@t3tools/client-runtime/work-item";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type BotSupervisionLaneSummary,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type WorkItemId,
  type WorkItemSummary,
  CommandId,
  isMeituanServiceEnabled,
} from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotInboxCard, BotSettledReceiptRow } from "./BotInboxCard";
import {
  botLaneDotClass,
  countMobileOpenCircuits,
  countMobileWatchdogAttention,
  filterMobileNonBotProjects,
  formatMobileTokenUsage,
  mobileContextUsagePercent,
  mobileContractLinePreview,
  mobileWatchdogTone,
  parseMobileLaneContract,
  rankMobileWatchdogTargets,
  withMobileBotTarget,
  type MobileWatchdogTone,
} from "./bot.logic";
import { useMobileBotInboxActions } from "./useMobileBotInboxActions";

const TAB_LABELS: Readonly<Record<BotSupervisionView, string | Msg>> = {
  router: msg`Router`,
  lanes: msg`Lanes`,
  watchdog: msg`Watchdog`,
  ledger: msg`Ledger`,
};

const LEDGER_STATUS_LABELS: Readonly<Record<BotLedgerDisplayStatus, string | Msg>> = {
  todo: msg`To do`,
  in_progress: msg`In progress`,
  in_review: msg`In review`,
  done: msg`Done`,
  archived: msg`Archived`,
};

const WATCHDOG_STATUS_LABELS: Readonly<Record<string, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Circuit open`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const TONE_DOT_CLASS: Readonly<Record<MobileWatchdogTone, string>> = {
  healthy: "bg-foreground-muted/50",
  muted: "bg-foreground-muted/30",
  attention: "bg-warning-foreground",
  danger: "bg-danger-foreground",
};

function StatusDot({ tone }: { readonly tone: MobileWatchdogTone }) {
  return <View className={cn("size-2 rounded-full", TONE_DOT_CLASS[tone])} />;
}

/**
 * Pushed route form: it owns the native AppBar so the panel gets correct status-bar insets and
 * hardware back handling even when the Bot tab renders in `headerOnly` mode.
 */
export function BotSupervisionRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly botName?: string;
  readonly initialTab?: BotSupervisionView;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, botName, initialTab } = route.params;
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "bot supervision dashboard" })`Supervision`}
        onBack={() => navigation.goBack()}
      />
      <ScreenContent surface="screen">
        <BotSupervisionScreen
          embedded
          environmentId={environmentId}
          botName={botName ?? ""}
          initialTab={initialTab}
          onClose={() => navigation.goBack()}
          onOpenThread={(threadId) =>
            navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }))
          }
        />
      </ScreenContent>
    </View>
  );
}

export function BotSupervisionScreen({
  environmentId,
  botName,
  initialTab = "router",
  onClose,
  onOpenThread,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly initialTab?: BotSupervisionView;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** The route screen draws the AppBar (and its safe area), so the panel does not repeat it. */
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [tab, setTab] = useState<BotSupervisionView>(initialTab);
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId, input: {} }),
  );
  const watchdogQuery = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const canAct = useAtomValue(serverEnvironment.botWatchdogAction.permissionAtom(environmentId));
  const runAction = useAtomCommand(serverEnvironment.botWatchdogAction, { reportFailure: false });
  const ensureLane = useAtomCommand(serverEnvironment.botLaneEnsure, { reportFailure: false });
  const canEnsureLane = useAtomValue(serverEnvironment.botLaneEnsure.permissionAtom(environmentId));
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });
  const canMutateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan, {
    reportFailure: false,
  });
  const canCreateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId),
  );
  // The ledger is one of four tabs; only subscribe to its list while it is visible.
  const workItemsQuery = useEnvironmentQuery(
    tab === "ledger"
      ? serverEnvironment.workItemsLive({ environmentId, input: { limit: 100 } })
      : null,
  );
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const meituanEnabled = isMeituanServiceEnabled(
    serverConfigs.get(environmentId)?.settings,
    "requirements",
  );
  const environmentProjects = useMemo(
    () =>
      projects.filter(
        (project) =>
          project.environmentId === environmentId &&
          !project.isScratch &&
          project.archivedAt === null,
      ),
    [environmentId, projects],
  );
  // The Todo picker only offers real business repositories, never the Bot's own workspace.
  const ledgerProjects = useMemo(
    () =>
      filterMobileNonBotProjects(projects, threadShells, serverConfigs).filter(
        (project) =>
          project.environmentId === environmentId &&
          !project.isScratch &&
          project.archivedAt === null,
      ),
    [environmentId, projects, serverConfigs, threadShells],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [todoTitle, setTodoTitle] = useState("");
  const [selectedTodoProjectId, setSelectedTodoProjectId] = useState<ProjectId | null>(null);
  const todoProjectId =
    ledgerProjects.find((project) => project.id === selectedTodoProjectId)?.id ??
    ledgerProjects[0]?.id ??
    null;
  const [nowMs] = useState(() => Date.now());
  const ledgerItems = useMemo(() => workItemsQuery.data?.items ?? [], [workItemsQuery.data]);
  const ledger = useMemo(
    () => partitionBotLedgerItems(ledgerItems, { nowMs, includeHistory }),
    [includeHistory, ledgerItems, nowMs],
  );

  const overview = useMemo(
    () => reconcileBotRouterOverviewWithShells(overviewQuery.data, environmentId, threadShells),
    [environmentId, overviewQuery.data, threadShells],
  );
  const lanes = useMemo(() => overview?.lanes ?? [], [overview]);
  const watchdog = watchdogQuery.data;
  const targets = useMemo(() => rankMobileWatchdogTargets(watchdog?.targets ?? []), [watchdog]);
  const botTarget = watchdog?.botTarget ?? null;
  const allTargets = useMemo(() => withMobileBotTarget(botTarget, targets), [botTarget, targets]);
  const attentionCount = useMemo(() => countMobileWatchdogAttention(allTargets), [allTargets]);
  const openCircuits = useMemo(() => countMobileOpenCircuits(allTargets), [allTargets]);

  const refresh = () => {
    overviewQuery.refresh();
    watchdogQuery.refresh();
  };

  const activeQuery =
    tab === "ledger" ? workItemsQuery : tab === "watchdog" ? watchdogQuery : overviewQuery;
  const activeRefreshing =
    tab === "ledger"
      ? workItemsQuery.isPending && workItemsQuery.data != null
      : tab === "watchdog"
        ? watchdogQuery.isPending && watchdogQuery.data != null
        : overviewQuery.isPending && overviewQuery.data != null;
  const refreshActiveTab =
    tab === "ledger"
      ? workItemsQuery.refresh
      : tab === "watchdog"
        ? watchdogQuery.refresh
        : overviewQuery.refresh;
  const activeQueryError = activeQuery.error ?? null;
  const activeQueryLoading = activeQuery.data == null && activeQuery.isPending === true;
  const activeQueryHidden =
    activeQueryLoading || (activeQueryError !== null && activeQuery.data == null);

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const watchdogAction = async (
    threadId: ThreadId,
    key: string,
    action: "recover_now" | "reset_circuit" | "mute" | "unmute",
    force = false,
  ) => {
    if (!canAct || busyId !== null) return;
    setBusyId(key);
    const result = await runAction({
      environmentId,
      input: {
        threadId,
        action,
        ...(force ? { force: true } : {}),
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setBusyId(null);
    if (result._tag === "Success") refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Watchdog action failed`, squashAtomCommandFailure(result));
  };

  const inbox = useMobileBotInboxActions({
    environmentId,
    overview,
    onRefresh: () => {
      refresh();
      workItemsQuery.refresh();
    },
    onOpenThread,
  });

  const confirmLedgerScope = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canMutateWorkItem || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:confirm`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(uuidv4()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not confirm the delivery scope`, squashAtomCommandFailure(result));
  };

  const refreshLedgerDelivery = async (item: WorkItemSummary) => {
    if (!canRefreshDelivery || busyId !== null) return;
    setBusyId(`${item.id}:refresh`);
    const result = await refreshDelivery({
      environmentId,
      input: { id: item.id as WorkItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(result));
  };

  const createLedgerMcm = async (delivery: BotLedgerDelivery) => {
    const activeThreadId = delivery.item.deliverySummary?.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      onOpenThread(activeThreadId);
      return;
    }
    if (!canCreateMcm || busyId !== null) return;
    setBusyId(`${delivery.item.id}:create_mcm`);
    const result = await createMcmPlan({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      workItemsQuery.refresh();
      onOpenThread(result.value.threadId);
    } else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the MCM plan`, squashAtomCommandFailure(result));
  };

  const skipLedgerRelease = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canSkipRelease || !canRefreshDelivery || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:skip_release`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(uuidv4()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    if (result._tag !== "Success") {
      setBusyId(null);
      if (!isAtomCommandInterrupted(result))
        fail(gt`Could not skip release`, squashAtomCommandFailure(result));
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    workItemsQuery.refresh();
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        Dialog.alert(
          gt`Choose the completed ONES state`,
          gt`Release was skipped. Select a completed state to finish this delivery.`,
        );
      }
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult))
      fail(gt`Could not refresh delivery`, squashAtomCommandFailure(refreshResult));
  };

  const createLedgerTodo = async () => {
    const title = todoTitle.trim();
    const projectId = todoProjectId;
    if (!title || projectId === null || !canCreateWorkItem || busyId !== null) return;
    setBusyId("new-todo");
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "create",
        commandId: CommandId.make(uuidv4()),
        projectId,
        title: title.slice(0, 300),
        description: "",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      setTodoTitle("");
      workItemsQuery.refresh();
    } else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the todo`, squashAtomCommandFailure(result));
  };

  const archiveLedgerTodo = async (item: WorkItemSummary) => {
    if (!canCreateWorkItem || busyId !== null) return;
    setBusyId(item.id);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(uuidv4()),
        id: item.id as WorkItemId,
        expectedVersion: item.version,
        archived: true,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not archive the todo`, squashAtomCommandFailure(result));
  };

  // Archiving must not be a one-way door: archived Todos get a restore path even when the Bot
  // hides the Requirements tab.
  const unarchiveLedgerTodo = async (item: WorkItemSummary) => {
    if (!canCreateWorkItem || busyId !== null) return;
    setBusyId(`${item.id}:unarchive`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(uuidv4()),
        id: item.id as WorkItemId,
        expectedVersion: item.version,
        archived: false,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      fail(gt`Could not restore the todo`, squashAtomCommandFailure(result));
  };

  const openLane = async (lane: BotSupervisionLaneSummary) => {
    if (busyId !== null) return;
    if (lane.laneExists) {
      onOpenThread(lane.laneThreadId);
      return;
    }
    if (!canEnsureLane) return;
    setBusyId(String(lane.targetThreadId));
    const result = await ensureLane({
      environmentId,
      input: { targetThreadId: lane.targetThreadId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      refresh();
      onOpenThread(result.value.laneThreadId);
    } else if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not start supervision lane`, squashAtomCommandFailure(result));
    }
  };

  return (
    <View className="flex-1 bg-screen">
      {embedded ? null : (
        <View className="flex-row items-center gap-2 border-b border-border/60 px-4 py-3">
          <View className="min-w-0 flex-1">
            <Text className="text-base font-t3-semibold">
              {gt({ context: "bot supervision dashboard" })`Supervision`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {botName}
            </Text>
          </View>
          <Button label={gt`Close`} size="compact" tone="text" onPress={onClose} />
        </View>
      )}

      <View className="flex-row gap-1 border-b border-border/60 px-4 py-2">
        {BOT_SUPERVISION_VIEWS.map((candidate) => (
          <Pressable
            key={candidate}
            accessibilityRole="button"
            accessibilityState={{ selected: tab === candidate }}
            onPress={() => setTab(candidate)}
            className={cn(
              "min-h-9 flex-1 items-center justify-center rounded-full px-3",
              tab === candidate ? "bg-secondary" : "bg-transparent",
            )}
          >
            <Text
              className={cn(
                "text-sm",
                tab === candidate ? "font-t3-medium text-foreground" : "text-foreground-muted",
              )}
              numberOfLines={1}
            >
              {m(TAB_LABELS[candidate])}
            </Text>
          </Pressable>
        ))}
      </View>

      <ScrollView
        contentContainerStyle={{ paddingBottom: 32 }}
        refreshControl={
          <RefreshControl refreshing={activeRefreshing} onRefresh={refreshActiveTab} />
        }
      >
        {activeQueryError !== null ? (
          <View className="mx-4 mt-3 flex-row items-center gap-3 rounded-2xl border border-danger-border bg-danger px-3.5 py-3">
            <Text className="min-w-0 flex-1 text-xs text-danger-foreground">
              {activeQueryError}
            </Text>
            <Button label={gt`Retry`} size="compact" tone="secondary" onPress={refreshActiveTab} />
          </View>
        ) : null}
        {activeQueryLoading ? (
          <View className="items-center justify-center gap-2 py-10">
            <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
            <Text className="text-sm text-foreground-muted">{gt`Loading…`}</Text>
          </View>
        ) : null}
        {tab === "router" && !activeQueryHidden ? (
          <View className="gap-5 px-4 pt-3">
            {inbox.items.map((item) => (
              <BotInboxCard
                key={item.id}
                item={item}
                inbox={inbox}
                onOpenThread={onOpenThread}
                onOpenLedger={() => setTab("ledger")}
              />
            ))}
            {inbox.settledReceipts.map((receipt) => (
              <BotSettledReceiptRow key={receipt.id} receipt={receipt} />
            ))}
            {inbox.items.length === 0 && inbox.settledReceipts.length === 0 ? (
              <Text className="py-3 text-sm text-foreground-muted">
                {gt`Nothing needs your attention.`}
              </Text>
            ) : null}
          </View>
        ) : null}

        {tab === "lanes" && !activeQueryHidden ? (
          <View className="px-4 pt-3">
            {lanes.length === 0 ? (
              <Text className="py-3 text-sm text-foreground-muted">{gt`No active lanes.`}</Text>
            ) : (
              lanes.map((lane) => (
                <LaneSummaryRow
                  key={String(lane.targetThreadId)}
                  environmentId={environmentId}
                  lane={lane}
                  busy={busyId === String(lane.targetThreadId)}
                  canEnsureLane={canEnsureLane}
                  onOpen={() => void openLane(lane)}
                  onOpenThread={() => onOpenThread(lane.targetThreadId)}
                />
              ))
            )}
          </View>
        ) : null}

        {tab === "ledger" && !activeQueryHidden ? (
          <View className="gap-4 px-4 pt-3">
            <View className="flex-row flex-wrap items-center gap-2">
              <Button
                label={
                  ledger.hiddenHistoryCount > 0 && !includeHistory
                    ? gt`Include history (${{ count: ledger.hiddenHistoryCount }})`
                    : gt`Include history`
                }
                size="compact"
                tone={includeHistory ? "secondary" : "text"}
                onPress={() => setIncludeHistory((value) => !value)}
              />
            </View>

            <Text className="text-xs font-t3-semibold text-foreground-muted">
              {gt`Active deliveries`}
            </Text>
            {ledger.activeDeliveries.length === 0 ? (
              <Text className="text-sm text-foreground-muted">{gt`No active deliveries.`}</Text>
            ) : (
              ledger.activeDeliveries.map((delivery) => {
                const summary = delivery.item.deliverySummary;
                const issue = delivery.item.issue;
                if (summary === undefined || issue === undefined) return null;
                const needsConfirmation = summary.progress === "needs_confirmation";
                const refreshable =
                  delivery.track === "meituan" ||
                  summary.error !== null ||
                  summary.progress === "awaiting_release" ||
                  summary.progress === "partially_released";
                const busyConfirm = busyId === `${delivery.item.id}:confirm`;
                const busyRefresh = busyId === `${delivery.item.id}:refresh`;
                const canManageRelease =
                  meituanEnabled &&
                  delivery.item.status !== "done" &&
                  canManageMeituanRelease(delivery.track, summary);
                const showOpenMcm = canManageRelease && summary.activeMcmThreadId !== undefined;
                const showCreateMcm =
                  canManageRelease && summary.activeMcmThreadId === undefined && canCreateMcm;
                const showSkipRelease = canManageRelease && canSkipRelease && canRefreshDelivery;
                return (
                  <View key={delivery.item.id} className="gap-1 border-b border-border/60 pb-3">
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Text className="rounded-full bg-secondary px-2 text-2xs text-foreground-muted">
                        {delivery.track === "meituan" ? gt`ONES` : gt`GitHub`}
                      </Text>
                      <Text className="font-mono text-xs text-foreground-muted">#{issue.id}</Text>
                      <Text
                        className="min-w-0 flex-1 text-sm font-t3-medium"
                        data-privacy="title"
                        numberOfLines={1}
                      >
                        {delivery.item.title}
                      </Text>
                      <Text className="rounded-full border border-border/60 px-2 text-2xs text-foreground-muted">
                        {m(LEDGER_STATUS_LABELS[botLedgerItemDisplayStatus(delivery.item)])}
                      </Text>
                    </View>
                    <Text className="text-xs text-foreground-muted tabular-nums">
                      {gt`PR`} {summary.mergedPullRequests}/{summary.requiredPullRequests}
                      {delivery.track === "meituan"
                        ? ` · ${gt`Services`} ${summary.releasedServices}/${summary.changedServices}`
                        : ""}
                    </Text>
                    {summary.error !== null ? (
                      <Text className="text-xs text-danger-foreground">{gt`Needs refresh`}</Text>
                    ) : null}
                    {(needsConfirmation && canMutateWorkItem) ||
                    (refreshable && canRefreshDelivery) ||
                    showOpenMcm ||
                    showCreateMcm ||
                    showSkipRelease ? (
                      <View className="mt-1 flex-row flex-wrap gap-2">
                        {needsConfirmation && canMutateWorkItem ? (
                          <Button
                            label={gt`Confirm scope`}
                            size="compact"
                            tone="secondary"
                            loading={busyConfirm}
                            disabled={busyId !== null}
                            onPress={() => void confirmLedgerScope(delivery)}
                          />
                        ) : null}
                        {refreshable && canRefreshDelivery ? (
                          <Button
                            label={gt`Refresh`}
                            size="compact"
                            tone="secondary"
                            loading={busyRefresh}
                            disabled={busyId !== null}
                            onPress={() => void refreshLedgerDelivery(delivery.item)}
                          />
                        ) : null}
                        {showOpenMcm ? (
                          <Button
                            label={gt`Open MCM session`}
                            size="compact"
                            tone="secondary"
                            disabled={busyId !== null}
                            onPress={() => void createLedgerMcm(delivery)}
                          />
                        ) : null}
                        {showCreateMcm ? (
                          <Button
                            label={gt`Create MCM`}
                            size="compact"
                            tone="primary"
                            loading={busyId === `${delivery.item.id}:create_mcm`}
                            disabled={busyId !== null}
                            onPress={() => void createLedgerMcm(delivery)}
                          />
                        ) : null}
                        {showSkipRelease ? (
                          <Button
                            label={gt`Skip release & finish`}
                            size="compact"
                            tone="secondary"
                            loading={busyId === `${delivery.item.id}:skip_release`}
                            disabled={busyId !== null}
                            onPress={() => void skipLedgerRelease(delivery)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}

            <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Todos`}</Text>
            {ledgerProjects.length > 1 ? (
              <View className="flex-row flex-wrap gap-2">
                {ledgerProjects.map((project) => {
                  const selected = project.id === todoProjectId;
                  return (
                    <Pressable
                      key={project.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setSelectedTodoProjectId(project.id)}
                    >
                      <Text
                        className={cn(
                          "max-w-48 rounded-full border px-3 py-1 text-xs",
                          selected
                            ? "border-primary bg-secondary text-foreground"
                            : "border-border text-foreground-muted",
                        )}
                        numberOfLines={1}
                      >
                        {project.title}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            <View className="flex-row items-center gap-2">
              <TextInput
                value={todoTitle}
                onChangeText={setTodoTitle}
                editable={canCreateWorkItem && todoProjectId !== null && busyId === null}
                placeholder={
                  todoProjectId === null ? gt`Add a project to create a todo` : gt`Add a todo`
                }
                placeholderTextColorClassName="accent-placeholder"
                returnKeyType="done"
                onSubmitEditing={() => void createLedgerTodo()}
                className="min-w-0 flex-1 rounded-full border border-input-border bg-input px-4 py-2 text-base text-foreground"
              />
              <Button
                label={gt`Add`}
                size="compact"
                tone="secondary"
                loading={busyId === "new-todo"}
                disabled={
                  todoTitle.trim() === "" ||
                  todoProjectId === null ||
                  !canCreateWorkItem ||
                  busyId !== null
                }
                onPress={() => void createLedgerTodo()}
              />
            </View>
            {ledger.todos.length === 0 ? (
              <Text className="text-sm text-foreground-muted">{gt`No open todos.`}</Text>
            ) : (
              ledger.todos.map((item) => {
                const projectTitle =
                  environmentProjects.find((project) => project.id === item.projectId)?.title ??
                  item.projectId;
                return (
                  <View
                    key={item.id}
                    className="flex-row items-center gap-2 border-b border-border/60 py-2"
                  >
                    <View className="min-w-0 flex-1">
                      <Text
                        className="text-sm font-t3-medium"
                        data-privacy="title"
                        numberOfLines={1}
                      >
                        {item.title}
                      </Text>
                      <Text className="text-2xs text-foreground-muted">
                        {projectTitle} · {m(LEDGER_STATUS_LABELS[botLedgerItemDisplayStatus(item)])}
                      </Text>
                    </View>
                    {canCreateWorkItem ? (
                      <Button
                        label={gt`Archive`}
                        size="compact"
                        tone="text"
                        loading={busyId === item.id}
                        disabled={busyId !== null}
                        onPress={() => void archiveLedgerTodo(item)}
                      />
                    ) : null}
                  </View>
                );
              })
            )}

            <Pressable onPress={() => setShowClosed((value) => !value)} className="py-1">
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                {gt`Closed & archived`} ({ledger.closedItems.length})
              </Text>
            </Pressable>
            {showClosed
              ? ledger.closedItems.map((item) => (
                  <View
                    key={item.id}
                    className="flex-row items-center gap-2 border-b border-border/60 py-1.5"
                  >
                    <Text
                      className="min-w-0 flex-1 text-xs text-foreground-muted"
                      data-privacy="title"
                      numberOfLines={1}
                    >
                      {item.title}
                    </Text>
                    <Text className="text-2xs text-foreground-muted">
                      {m(LEDGER_STATUS_LABELS[botLedgerItemDisplayStatus(item)])}
                    </Text>
                    {item.issue === undefined && item.archived && canCreateWorkItem ? (
                      <Button
                        label={gt`Restore`}
                        size="compact"
                        tone="text"
                        loading={busyId === `${item.id}:unarchive`}
                        disabled={busyId !== null}
                        onPress={() => void unarchiveLedgerTodo(item)}
                      />
                    ) : null}
                  </View>
                ))
              : null}
            {ledger.hiddenHistoryCount > 0 && !includeHistory ? (
              <Pressable onPress={() => setIncludeHistory(true)} className="py-1">
                <Text className="text-2xs text-foreground-muted">
                  {gt`${{ count: ledger.hiddenHistoryCount }} older items hidden. Include history.`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {tab === "watchdog" && !activeQueryHidden ? (
          <View className="px-4 pt-3">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: diagnosticsOpen }}
              onPress={() => setDiagnosticsOpen((value) => !value)}
              className="mb-2 self-start py-1"
            >
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                {gt`Diagnostics`}
              </Text>
            </Pressable>
            {diagnosticsOpen ? (
              <View className="mb-4 gap-2 border-b border-border/60 pb-3">
                <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
                  <Text className="text-xs text-foreground-muted">
                    {gt`Context`}{" "}
                    {formatMobileTokenUsage(
                      overview?.routerContextTokens ?? null,
                      overview?.routerContextWindowTokens ?? null,
                    )}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {gt`Bypassed`} {overview?.totalBypassedEventCount ?? 0}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {gt`Needs a person`} {inbox.items.length}
                  </Text>
                </View>
                <View className="h-0.5 w-40 overflow-hidden rounded-full bg-foreground-muted/15">
                  <View
                    className="h-full rounded-full bg-foreground/50"
                    style={{
                      width: `${mobileContextUsagePercent(
                        overview?.routerContextTokens ?? null,
                        overview?.routerContextWindowTokens ?? null,
                      )}%`,
                    }}
                  />
                </View>
              </View>
            ) : null}
            <Text className="text-xs text-foreground-muted">
              {attentionCount === 1
                ? gt`1 needs attention`
                : gt`${{ count: attentionCount }} need attention`}
              {openCircuits > 0
                ? ` · ${
                    openCircuits === 1
                      ? gt`1 circuit open`
                      : gt`${{ count: openCircuits }} circuits open`
                  }`
                : ""}
            </Text>
            {botTarget !== null ? (
              <WatchdogTargetRow
                target={botTarget}
                canAct={canAct}
                busy={busyId === `bot:${botTarget.threadId}`}
                onAction={(action, force) =>
                  void watchdogAction(
                    botTarget.threadId,
                    `bot:${botTarget.threadId}`,
                    action,
                    force,
                  )
                }
              />
            ) : null}
            <View className="mt-2 border-t border-border/60">
              {targets.length === 0 ? (
                <Text className="py-3 text-sm text-foreground-muted">
                  {gt`No supervised threads yet.`}
                </Text>
              ) : (
                targets.map((target) => (
                  <WatchdogTargetRow
                    key={String(target.threadId)}
                    target={target}
                    canAct={canAct}
                    busy={busyId === `t:${target.threadId}`}
                    onAction={(action, force) =>
                      void watchdogAction(target.threadId, `t:${target.threadId}`, action, force)
                    }
                  />
                ))
              )}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

function LaneSummaryRow({
  environmentId,
  lane,
  busy,
  canEnsureLane,
  onOpen,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly lane: BotSupervisionLaneSummary;
  readonly busy: boolean;
  readonly canEnsureLane: boolean;
  readonly onOpen: () => void;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // Reading the lane contract hits the filesystem, so only fetch it once the row is expanded.
  const [showContract, setShowContract] = useState(false);
  const laneQuery = useEnvironmentQuery(
    showContract
      ? serverEnvironment.botLaneRead({
          environmentId,
          input: { threadId: lane.targetThreadId },
        })
      : null,
  );
  const contract = parseMobileLaneContract(laneQuery.data?.content ?? null);
  const goal = mobileContractLinePreview(contract.goal);
  return (
    <View className="gap-1 border-b border-border/60 py-3">
      <View className="flex-row items-center gap-2">
        <View className={cn("size-2 shrink-0 rounded-full", botLaneDotClass(lane))} />
        <Text
          className="min-w-0 flex-1 text-sm font-t3-medium"
          data-privacy="title"
          numberOfLines={1}
        >
          {lane.targetTitle}
        </Text>
        {hasBotSupervisionLaneError(lane) ? (
          <Text className="shrink-0 text-2xs font-t3-medium text-warning-foreground">
            {m(BOT_SUPERVISION_LANE_ERROR_LABEL)}
          </Text>
        ) : null}
        <Text className="text-xs text-foreground-muted tabular-nums">
          {lane.bypassedEventCount}
        </Text>
      </View>
      {showContract ? (
        laneQuery.isPending ? (
          <Text className="text-2xs text-foreground-muted">{gt`Loading contract…`}</Text>
        ) : contract.branch !== null || goal !== null ? (
          <>
            {contract.branch !== null ? (
              <Text className="text-2xs text-foreground-muted">{contract.branch}</Text>
            ) : null}
            {goal !== null ? (
              <Text
                className="text-xs text-foreground-muted"
                data-privacy="title"
                numberOfLines={2}
              >
                {gt`Goal`}: {goal}
              </Text>
            ) : null}
          </>
        ) : (
          <Text className="text-2xs text-foreground-muted">{gt`No contract yet.`}</Text>
        )
      ) : null}
      <View className="mt-1 flex-row flex-wrap gap-2">
        <Button
          label={lane.laneExists ? gt`Open lane` : gt`Start lane`}
          size="compact"
          tone="secondary"
          loading={busy}
          disabled={!lane.laneExists && !canEnsureLane}
          onPress={onOpen}
        />
        <Button label={gt`Open thread`} size="compact" tone="text" onPress={onOpenThread} />
        <Button
          label={showContract ? gt`Hide contract` : gt`Contract`}
          size="compact"
          tone="text"
          onPress={() => setShowContract((value) => !value)}
        />
      </View>
    </View>
  );
}

function WatchdogTargetRow({
  target,
  canAct,
  busy,
  onAction,
}: {
  readonly target: BotWatchdogTargetSnapshot;
  readonly canAct: boolean;
  readonly busy: boolean;
  readonly onAction: (
    action: "recover_now" | "reset_circuit" | "mute" | "unmute",
    force?: boolean,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const tone = mobileWatchdogTone(target.healthStatus);
  const muted = target.mutedUntil !== null;
  const awaitingConfirmation = target.healthStatus === "awaiting_confirmation";
  return (
    <View className="gap-1 border-b border-border/60 py-3">
      <View className="flex-row items-center gap-2">
        <StatusDot tone={tone} />
        <Text
          className="min-w-0 flex-1 text-sm font-t3-medium"
          data-privacy="title"
          numberOfLines={1}
        >
          {target.title}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {m(WATCHDOG_STATUS_LABELS[target.healthStatus] ?? msg`Unknown`)}
        </Text>
      </View>
      <Text className="text-2xs text-foreground-muted tabular-nums">
        {gt({ context: "watchdog recovery attempts label" })`Recovery`}{" "}
        {`${target.recoveryCount}/${target.maxRecoveryAttempts}`} ·{" "}
        {target.circuitState === "open" ? gt`Circuit open` : gt`Circuit closed`}
      </Text>
      {canAct ? (
        <View className="mt-1 flex-row flex-wrap gap-2">
          <Button
            label={awaitingConfirmation ? gt`Confirm recovery` : gt`Recover now`}
            size="compact"
            tone="secondary"
            loading={busy}
            onPress={() => onAction("recover_now", awaitingConfirmation)}
          />
          {target.circuitState === "open" ? (
            <Button
              label={gt`Reset circuit`}
              size="compact"
              tone="secondary"
              loading={busy}
              onPress={() => onAction("reset_circuit")}
            />
          ) : null}
          <Button
            label={muted ? gt`Unmute` : gt`Mute`}
            size="compact"
            tone="text"
            loading={busy}
            onPress={() => onAction(muted ? "unmute" : "mute")}
          />
        </View>
      ) : null}
    </View>
  );
}
