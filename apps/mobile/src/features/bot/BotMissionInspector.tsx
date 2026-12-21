import { useAtomValue } from "@effect/atom-react";
import {
  buildBotMissionFleet,
  contractLinePreview,
  countWatchdogAttention,
  filterNonBotProjects,
  parseLaneContract,
  rankWatchdogTargets,
  watchdogTone,
  withBotTarget,
  type BotMissionFleetRowStatus,
} from "@t3tools/client-runtime/bot";
import {
  BOT_SUPERVISION_LANE_ERROR_LABEL,
  hasBotSupervisionLaneError,
  reconcileBotRouterOverviewWithShells,
  type BotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type WorkItemId,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { LegendList } from "@legendapp/list/react-native";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { use, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { SheetPane } from "../../components/ui/SheetPane";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { InspectorSheetContext } from "../layout/inspector-sheet-context";
import { BotInboxCard, BotSettledReceiptRow } from "./BotInboxCard";
import { formatMobileCompactAge } from "./bot.logic";
import { updateMobileBotSupervision } from "./botSupervisionUpdates";
import { useMobileBotInboxActions } from "./useMobileBotInboxActions";

export type BotMissionTab = "queue" | "fleet";

export function botMissionTabForView(view: string | undefined): BotMissionTab {
  return view === "fleet" || view === "ledger" || view === "lanes" || view === "watchdog"
    ? "fleet"
    : "queue";
}

const WATCHDOG_STATUS_LABELS: Readonly<Record<string, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Auto-retry paused`,
  muted: msg`Muted`,
};

const FLEET_STATUS_DOT: Readonly<Record<BotMissionFleetRowStatus, string>> = {
  danger: "bg-danger-foreground",
  attention: "bg-warning-foreground",
  running: "bg-adaptive-emerald-600-400",
  ready: "bg-foreground-muted/50",
  muted: "bg-foreground-muted/30",
};

const WATCHDOG_TONE_DOT = {
  healthy: "bg-adaptive-emerald-600-400",
  attention: "bg-warning-foreground",
  danger: "bg-danger-foreground",
  muted: "bg-foreground-muted/30",
} as const;

function MissionTabButton(props: {
  readonly label: string;
  readonly count: number;
  readonly selected: boolean;
  readonly tone: "warning" | "neutral";
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "min-h-9 flex-1 flex-row items-center justify-center gap-1.5 rounded-lg px-3 py-1.5",
        props.selected
          ? "border border-border/60 bg-card"
          : "border border-transparent bg-transparent",
      )}
    >
      <Text
        className={cn(
          "shrink text-sm",
          props.selected
            ? "font-t3-semibold text-foreground"
            : "font-t3-medium text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      {props.count > 0 ? (
        <Text
          className={cn(
            "shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
            props.tone === "warning"
              ? "bg-warning/20 text-warning-foreground"
              : "bg-subtle-strong text-foreground-muted",
          )}
        >
          {props.count}
        </Text>
      ) : null}
    </Pressable>
  );
}

function FleetLaneGoal(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const laneQuery = useEnvironmentQuery(
    serverEnvironment.botLaneRead({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const goal = contractLinePreview(parseLaneContract(laneQuery.data?.content ?? null).goal);
  if (goal === null) return null;
  return (
    <View className="gap-0.5">
      <Text className="text-2xs font-t3-medium text-foreground-muted">{gt`Supervision goal`}</Text>
      <Text data-privacy="message" className="text-xs text-foreground">
        {goal}
      </Text>
    </View>
  );
}

function ErrorBanner(props: {
  readonly message: string;
  readonly onRetry: () => void;
  readonly refreshing?: boolean;
}) {
  const gt = useGT();
  return (
    <View className="mx-4 mt-2 flex-row items-center gap-3 rounded-2xl border border-danger-border bg-danger px-3.5 py-3">
      <Text className="min-w-0 flex-1 text-xs text-danger-foreground">{props.message}</Text>
      <Button
        label={gt`Retry`}
        size="inline"
        tone="secondary"
        loading={props.refreshing}
        onPress={props.onRetry}
      />
    </View>
  );
}

function LoadingState() {
  const gt = useGT();
  return (
    <View className="items-center justify-center gap-2 py-10">
      <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      <Text className="text-sm text-foreground-muted">{gt`Loading…`}</Text>
    </View>
  );
}

function QueueEmptyState(props: { readonly botName: string; readonly settled: boolean }) {
  const gt = useGT();
  if (props.settled) {
    return (
      <View className="items-center gap-1 px-4 py-10">
        <Text className="text-sm font-t3-medium text-foreground">{gt`All caught up`}</Text>
        <Text className="text-center text-xs text-foreground-muted">
          {gt`Nothing needs your call right now.`}
        </Text>
      </View>
    );
  }
  return (
    <View className="items-center gap-1 px-4 py-10">
      <Text className="text-sm font-t3-medium text-foreground">{gt`Nothing needs your call yet`}</Text>
      <Text className="text-center text-xs text-foreground-muted">
        {gt`Approvals, questions, and triage proposals from ${{ name: props.botName }} appear here.`}
      </Text>
    </View>
  );
}

function UpdateDigestGroup(props: {
  readonly group: BotRouterUpdateGroup;
  readonly inbox: ReturnType<typeof useMobileBotInboxActions>;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { group, inbox } = props;
  const laneExists =
    group.laneThreadId !== null && inbox.existingLaneIds.has(String(group.laneThreadId));
  const openId = group.targetThreadId ?? (laneExists ? group.laneThreadId : null);
  const busy = inbox.busyGroupKeys.has(group.key) || inbox.clearingAllUpdates;
  const subtitle = [
    group.milestoneCount > 0
      ? gt`${plural(
          { count: group.milestoneCount },
          {
            "=1": "Milestone ready",
            other: part`${{ count: group.milestoneCount }} milestones ready`,
          },
        )}`
      : null,
    group.mentionCount > 0
      ? gt`${plural(
          { count: group.mentionCount },
          {
            "=1": "Mentioned",
            other: part`${{ count: group.mentionCount }} mentions`,
          },
        )}`
      : null,
  ]
    .filter((entry): entry is string => entry !== null)
    .join(" · ");

  return (
    <View className="min-h-11 flex-row items-center gap-2 border-b border-border/50 py-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={group.targetTitle}
        className="min-h-11 min-w-0 flex-1 justify-center gap-0.5"
        disabled={openId === null}
        onPress={() => {
          if (openId !== null) props.onOpenThread(openId);
        }}
      >
        <View className="flex-row items-center gap-1.5">
          <Text
            data-privacy="title"
            className="min-w-0 shrink text-sm font-t3-medium text-foreground"
            numberOfLines={1}
          >
            {group.targetTitle}
          </Text>
          {group.items.length > 1 ? (
            <Text className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-2xs font-t3-semibold text-foreground tabular-nums">
              ×{group.items.length}
            </Text>
          ) : null}
        </View>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {subtitle}
        </Text>
      </Pressable>
      {inbox.permissions.canDismiss ? (
        <Button
          label={gt`Dismiss`}
          size="inline"
          tone="text"
          loading={busy}
          disabled={busy}
          onPress={() => void inbox.dismissGroup(group)}
        />
      ) : null}
    </View>
  );
}

function QueueFooter(props: {
  readonly inbox: ReturnType<typeof useMobileBotInboxActions>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly showUpdates: boolean;
}) {
  const gt = useGT();
  const { inbox } = props;
  const updates = inbox.buckets.updates;
  const receipts = inbox.settledReceipts;
  if ((!props.showUpdates || updates.length === 0) && receipts.length === 0) return null;
  return (
    <View className="gap-3 pt-3">
      {props.showUpdates && updates.length > 0 ? (
        <View className="gap-1">
          <View className="flex-row items-center justify-between gap-2 px-1">
            <Text className="text-xs font-t3-semibold text-foreground-muted">
              {gt`Recent updates`}
            </Text>
            {inbox.permissions.canDismiss ? (
              <Button
                label={gt`Clear all`}
                size="inline"
                tone="text"
                loading={inbox.clearingAllUpdates}
                disabled={inbox.clearingAllUpdates}
                onPress={() => void inbox.dismissAllUpdates()}
              />
            ) : null}
          </View>
          {updates.map((group) => (
            <UpdateDigestGroup
              key={group.key}
              group={group}
              inbox={inbox}
              onOpenThread={props.onOpenThread}
            />
          ))}
        </View>
      ) : null}
      {receipts.length > 0 ? (
        <View className="gap-1">
          <Text className="px-1 text-xs font-t3-semibold text-foreground-muted">{gt`Handled`}</Text>
          {receipts.map((receipt) => (
            <BotSettledReceiptRow key={receipt.id} receipt={receipt} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function BotMissionInspector(props: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly activeTab: BotMissionTab;
  readonly onTabChange: (tab: BotMissionTab) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly currentThreadId?: ThreadId | null;
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const closeInspectorSheet = use(InspectorSheetContext);
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId: props.environmentId, input: {} }),
  );
  const watchdogQuery = useEnvironmentQuery(
    props.activeTab === "fleet"
      ? serverEnvironment.botWatchdogSnapshot({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(props.environmentId);
  const workItemsSupported = serverConfig?.workItems === true;
  const workItemsQuery = useEnvironmentQuery(
    props.activeTab === "fleet" && workItemsSupported
      ? serverEnvironment.workItemsLive({
          environmentId: props.environmentId,
          input: { limit: 100 },
        })
      : null,
  );
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const canAct = useAtomValue(
    serverEnvironment.botWatchdogAction.permissionAtom(props.environmentId),
  );
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const canCreateWorkItem = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(props.environmentId),
  );
  const runWatchdogAction = useAtomCommand(serverEnvironment.botWatchdogAction, {
    reportFailure: false,
  });
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });

  const [selectedFleetRowId, setSelectedFleetRowId] = useState<ThreadId | null>(null);
  const [pausedOpen, setPausedOpen] = useState(false);
  const [probeOpen, setProbeOpen] = useState(false);
  const [todoTitle, setTodoTitle] = useState("");
  const [todoBusy, setTodoBusy] = useState(false);
  const [rowBusyKey, setRowBusyKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const overview = useMemo(
    () =>
      reconcileBotRouterOverviewWithShells(overviewQuery.data, props.environmentId, threadShells),
    [overviewQuery.data, props.environmentId, threadShells],
  );

  const openThread = (threadId: ThreadId) => {
    if (closeInspectorSheet !== null) {
      closeInspectorSheet(() => props.onOpenThread(threadId));
      return;
    }
    props.onOpenThread(threadId);
  };

  const refreshAll = () => {
    setNowMs(Date.now());
    overviewQuery.refresh();
    watchdogQuery.refresh();
    if (workItemsSupported) workItemsQuery.refresh();
  };

  const inbox = useMobileBotInboxActions({
    environmentId: props.environmentId,
    overview,
    onRefresh: refreshAll,
    onOpenThread: openThread,
    currentThreadId: props.currentThreadId ?? null,
  });

  const fleetSettings = useMemo(
    () => ({ ...DEFAULT_SERVER_SETTINGS, ...serverConfig?.settings }),
    [serverConfig],
  );
  const watchdogData = watchdogQuery.data;
  const rankedTargets = useMemo(
    () => rankWatchdogTargets(watchdogData?.targets ?? []),
    [watchdogData],
  );
  const allWatchdogTargets = useMemo(
    () => withBotTarget(watchdogData?.botTarget ?? null, rankedTargets),
    [rankedTargets, watchdogData],
  );
  const attentionCount = useMemo(
    () => countWatchdogAttention(allWatchdogTargets),
    [allWatchdogTargets],
  );
  const workItems = useMemo(
    () => (workItemsSupported ? (workItemsQuery.data?.items ?? []) : []),
    [workItemsQuery.data, workItemsSupported],
  );
  const fleet = useMemo(
    () =>
      buildBotMissionFleet({
        environmentId: props.environmentId,
        settings: fleetSettings,
        threads: threadShells,
        projects,
        lanes: overview?.lanes ?? [],
        watchdogTargets: allWatchdogTargets,
        workItems,
        nowMs,
      }),
    [
      allWatchdogTargets,
      fleetSettings,
      nowMs,
      overview?.lanes,
      projects,
      props.environmentId,
      threadShells,
      workItems,
    ],
  );
  const ledgerProjects = useMemo(
    () =>
      filterNonBotProjects(projects, threadShells, serverConfigs).filter(
        (project) =>
          project.environmentId === props.environmentId &&
          !project.isScratch &&
          project.archivedAt === null,
      ),
    [projects, props.environmentId, serverConfigs, threadShells],
  );
  const todoProjectId = ledgerProjects[0]?.id ?? null;

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const refreshRowActions = () => {
    overviewQuery.refresh();
    watchdogQuery.refresh();
    if (workItemsSupported) workItemsQuery.refresh();
  };

  const runFleetWatchdogAction = async (
    threadId: ThreadId,
    action: "reset_circuit" | "mute" | "unmute",
    key: string,
  ) => {
    if (!canAct || rowBusyKey !== null) return;
    setRowBusyKey(key);
    const result = await runWatchdogAction({
      environmentId: props.environmentId,
      input: {
        threadId,
        action,
        ...(action === "mute" ? { durationMinutes: 60 } : {}),
      },
    });
    setRowBusyKey(null);
    if (result._tag === "Success") {
      refreshRowActions();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Watchdog action failed`, squashAtomCommandFailure(result));
  };

  const updateSupervision = async (threadId: ThreadId, action: "pause" | "resume", key: string) => {
    if (!canUpdateSettings || rowBusyKey !== null) return;
    setRowBusyKey(key);
    const result = await updateMobileBotSupervision(props.environmentId, threadId, action);
    setRowBusyKey(null);
    if (result === null) return;
    if (result._tag === "Success") {
      refreshRowActions();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not update supervision`, squashAtomCommandFailure(result));
  };

  const createTodo = async () => {
    const title = todoTitle.trim();
    const projectId = todoProjectId;
    if (!workItemsSupported || title === "" || projectId === null || !canCreateWorkItem || todoBusy)
      return;
    setTodoBusy(true);
    const result = await mutateWorkItem({
      environmentId: props.environmentId,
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
    setTodoBusy(false);
    if (result._tag === "Success") {
      setTodoTitle("");
      if (workItemsSupported) workItemsQuery.refresh();
      overviewQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not create the todo`, squashAtomCommandFailure(result));
  };

  const archiveTodo = async (item: WorkItemSummary) => {
    if (!workItemsSupported || !canCreateWorkItem || rowBusyKey !== null) return;
    setRowBusyKey(`${item.id}:archive`);
    const result = await mutateWorkItem({
      environmentId: props.environmentId,
      input: {
        type: "archive",
        commandId: CommandId.make(uuidv4()),
        id: item.id as WorkItemId,
        expectedVersion: item.version,
        archived: true,
      },
    });
    setRowBusyKey(null);
    if (result._tag === "Success") {
      if (workItemsSupported) workItemsQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result))
      fail(gt`Could not archive the todo`, squashAtomCommandFailure(result));
  };

  const startTodo = (item: WorkItemSummary) => {
    const botThreadId = overview?.botThreadId ?? props.currentThreadId ?? null;
    if (botThreadId !== null) {
      const draftKey = scopedThreadKey({
        environmentId: props.environmentId,
        threadId: botThreadId,
      });
      const existing = getComposerDraftSnapshot(draftKey).text;
      const projectTitle = projectTitleFor(item.projectId);
      const prompt = [
        gt`Pick up this work item and drive it to delivery.`,
        gt`Work item: ${{ title: item.title }}`,
        gt`Work item id: ${{ workItemId: item.id }}`,
        ...(projectTitle !== null ? [gt`Project: ${{ projectTitle }}`] : []),
      ].join("\n");
      appendComposerDraftText(draftKey, existing.trim() === "" ? prompt : `\n\n${prompt}`);
    }
    if (closeInspectorSheet !== null) {
      closeInspectorSheet();
      return;
    }
    if (botThreadId !== null && botThreadId !== props.currentThreadId) {
      openThread(botThreadId);
    }
  };

  const botTarget = watchdogData?.botTarget ?? null;
  const lastChecked = botTarget?.lastCheckedAt ?? watchdogData?.updatedAt ?? null;
  const effectiveNowMs = Math.max(nowMs, lastChecked !== null ? Date.parse(lastChecked) || 0 : 0);
  const checkedAge = formatMobileCompactAge(lastChecked, effectiveNowMs);
  const healthLabel =
    attentionCount > 0
      ? gt`${{ count: attentionCount }} attention`
      : checkedAge === ""
        ? gt`Healthy`
        : gt`Healthy · ${{ age: checkedAge }}`;
  const healthDot = allWatchdogTargets.some(
    (target) => watchdogTone(target.healthStatus) === "danger",
  )
    ? WATCHDOG_TONE_DOT.danger
    : attentionCount > 0
      ? WATCHDOG_TONE_DOT.attention
      : WATCHDOG_TONE_DOT.healthy;
  const waitingCount = fleet.summary.attention + fleet.summary.danger;
  const needsYou = inbox.buckets.needsYou;
  const updates = inbox.buckets.updates;
  const hasHistory =
    (overview?.totalBypassedEventCount ?? 0) > 0 ||
    (overview?.totalEscalatedEventCount ?? 0) > 0 ||
    inbox.settledReceipts.length > 0 ||
    updates.length > 0;
  const overviewLoading = overviewQuery.data == null && overviewQuery.isPending;
  const overviewError = overviewQuery.error;
  const fleetError =
    overviewError ?? watchdogQuery.error ?? (workItemsSupported ? workItemsQuery.error : null);
  const refreshing = overviewQuery.isPending && overviewQuery.data != null;
  const projectTitleFor = (projectId: ProjectId) =>
    projects.find(
      (project) => project.environmentId === props.environmentId && project.id === projectId,
    )?.title ?? null;

  const queueTab = overviewLoading ? (
    <LoadingState />
  ) : overviewError !== null && overviewQuery.data == null ? (
    <ErrorBanner message={overviewError} onRetry={overviewQuery.refresh} />
  ) : (
    <View className="flex-1">
      {overviewError !== null ? (
        <ErrorBanner message={overviewError} onRetry={overviewQuery.refresh} />
      ) : null}
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={needsYou}
        extraData={inbox}
        keyExtractor={(item) => item.id}
        estimatedItemSize={140}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={overviewQuery.refresh} />
        }
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 32 }}
        renderItem={({ item }) => (
          <BotInboxCard
            item={item}
            inbox={inbox}
            onOpenThread={openThread}
            onOpenLedger={() => props.onTabChange("fleet")}
          />
        )}
        ListEmptyComponent={<QueueEmptyState botName={props.botName} settled={hasHistory} />}
        ListFooterComponent={
          <QueueFooter
            inbox={inbox}
            onOpenThread={openThread}
            showUpdates={needsYou.length === 0}
          />
        }
      />
    </View>
  );

  const fleetFooter = (
    <View className="gap-4 pt-4">
      {fleet.pausedRows.length > 0 ? (
        <View className="gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: pausedOpen }}
            onPress={() => setPausedOpen((value) => !value)}
            className="min-h-11 flex-row items-center justify-between px-1"
          >
            <Text className="text-xs font-t3-semibold text-foreground-muted">
              {gt`Paused supervision`} ({fleet.pausedRows.length})
            </Text>
            <Text className="text-xs text-foreground-muted">
              {pausedOpen ? gt`Hide` : gt`Show`}
            </Text>
          </Pressable>
          {pausedOpen
            ? fleet.pausedRows.map((row) => (
                <View
                  key={String(row.id)}
                  className="flex-row items-center gap-2 border-b border-border/60 py-2"
                >
                  <View className="min-w-0 flex-1">
                    <Text
                      data-privacy="title"
                      className="text-sm text-foreground"
                      numberOfLines={1}
                    >
                      {row.title}
                    </Text>
                    {row.projectTitle !== null ? (
                      <Text
                        data-privacy="project"
                        className="text-2xs text-foreground-muted"
                        numberOfLines={1}
                      >
                        {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                      </Text>
                    ) : null}
                  </View>
                  <Button
                    label={gt`Resume`}
                    size="inline"
                    tone="secondary"
                    loading={rowBusyKey === `${row.id}:resume`}
                    disabled={rowBusyKey !== null || !canUpdateSettings}
                    onPress={() => void updateSupervision(row.id, "resume", `${row.id}:resume`)}
                  />
                </View>
              ))
            : null}
        </View>
      ) : null}

      {fleet.unlinkedDeliveries.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-semibold text-foreground-muted">
            {gt`Other deliveries`}
          </Text>
          {fleet.unlinkedDeliveries.map((item) => {
            const provider = item.issue?.provider;
            const tracker =
              provider === "meituan" ? gt`ONES` : provider === "github" ? gt`GitHub` : null;
            return (
              <View key={item.id} className="gap-0.5 border-b border-border/60 py-2">
                <Text data-privacy="title" className="text-sm text-foreground" numberOfLines={1}>
                  {item.title}
                </Text>
                <Text className="text-2xs text-foreground-muted">
                  {tracker !== null && item.issue !== undefined
                    ? `${tracker} #${item.issue.id}`
                    : item.status}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );

  const todoDock = (
    <View
      className="gap-2 border-t border-border/60 bg-screen px-4 pt-3"
      style={{ paddingBottom: Math.max(insets.bottom, 16) }}
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Todo`}</Text>
        <Text className="text-2xs text-foreground-muted tabular-nums">{fleet.todos.length}</Text>
      </View>
      <View className="flex-row items-center gap-2">
        <AppTextInput
          accessibilityLabel={gt`New todo`}
          value={todoTitle}
          onChangeText={setTodoTitle}
          editable={workItemsSupported && canCreateWorkItem && todoProjectId !== null && !todoBusy}
          placeholder={
            todoProjectId === null ? gt`Add a project to create a todo` : gt`Add a todo…`
          }
          returnKeyType="done"
          textAlignVertical="center"
          onSubmitEditing={() => void createTodo()}
          className="min-h-[36px] min-w-0 flex-1 rounded-full border border-input-border bg-input px-4 py-1.5 text-sm text-foreground"
        />
        <Button
          label={gt`Add`}
          size="compact"
          tone="primary"
          loading={todoBusy}
          disabled={
            !workItemsSupported ||
            todoTitle.trim() === "" ||
            todoProjectId === null ||
            !canCreateWorkItem ||
            todoBusy
          }
          onPress={() => void createTodo()}
        />
      </View>
      {fleet.todos.length === 0 ? (
        <Text className="text-xs text-foreground-muted">{gt`No open todos.`}</Text>
      ) : (
        <ScrollView className="max-h-36" nestedScrollEnabled>
          {fleet.todos.map((item) => {
            const projectTitle = projectTitleFor(item.projectId);
            return (
              <View
                key={item.id}
                className="flex-row items-center gap-2 border-t border-border/50 py-1"
              >
                <View className="min-w-0 flex-1 gap-0.5 py-1.5">
                  <Text
                    data-privacy="title"
                    className="text-sm font-t3-medium text-foreground"
                    numberOfLines={1}
                  >
                    {item.title}
                  </Text>
                  {projectTitle !== null ? (
                    <Text
                      data-privacy="project"
                      className="text-2xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {projectTitle}
                    </Text>
                  ) : null}
                </View>
                <View className="shrink-0 flex-row items-center gap-1">
                  <Button
                    label={gt`Start thread`}
                    size="inline"
                    tone="secondary"
                    onPress={() => startTodo(item)}
                  />
                  {canCreateWorkItem ? (
                    <Button
                      label={gt`Archive`}
                      size="inline"
                      tone="text"
                      loading={rowBusyKey === `${item.id}:archive`}
                      disabled={rowBusyKey !== null}
                      onPress={() => void archiveTodo(item)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );

  const probeStrip = probeOpen ? (
    <View className="mx-4 mt-2 gap-2 rounded-2xl border border-border/70 bg-card p-3">
      <View className="flex-row items-center gap-2">
        <View
          className={cn(
            "size-2 shrink-0 rounded-full",
            botTarget === null
              ? "bg-foreground-muted/30"
              : WATCHDOG_TONE_DOT[watchdogTone(botTarget.healthStatus)],
          )}
        />
        <Text className="text-xs font-t3-semibold text-foreground">{gt`Bot self-check`}</Text>
        {botTarget !== null ? (
          <Text className="text-xs text-foreground-muted">
            {m(WATCHDOG_STATUS_LABELS[botTarget.healthStatus] ?? msg`Unknown`)}
          </Text>
        ) : null}
      </View>
      {botTarget !== null ? (
        <>
          <Text className="text-2xs text-foreground-muted tabular-nums">
            {gt({ context: "watchdog recovery attempts label" })`Recovery`}{" "}
            {`${botTarget.recoveryCount}/${botTarget.maxRecoveryAttempts}`} ·{" "}
            {botTarget.circuitState === "open" ? gt`Auto-retry paused` : gt`Auto-retry active`}
          </Text>
          {botTarget.lastErrorSummary !== null ||
          botTarget.confirmationReason !== null ||
          (botTarget.tier2Summary ?? null) !== null ? (
            <Text className="text-xs text-warning-foreground">
              {botTarget.lastErrorSummary ?? botTarget.confirmationReason ?? botTarget.tier2Summary}
            </Text>
          ) : null}
        </>
      ) : (
        <Text className="text-xs text-foreground-muted">{gt`No self-check reported yet.`}</Text>
      )}
      <View className="flex-row items-center gap-2">
        <Button
          label={gt`Refresh`}
          size="inline"
          tone="secondary"
          loading={watchdogQuery.isPending}
          onPress={() => {
            setNowMs(Date.now());
            watchdogQuery.refresh();
            overviewQuery.refresh();
          }}
        />
      </View>
    </View>
  ) : null;

  const fleetTab = overviewLoading ? (
    <LoadingState />
  ) : overviewError !== null && overviewQuery.data == null ? (
    <ErrorBanner
      message={overviewError}
      onRetry={refreshAll}
      refreshing={watchdogQuery.isPending}
    />
  ) : (
    <View className="flex-1">
      {fleetError !== null ? <ErrorBanner message={fleetError} onRetry={refreshAll} /> : null}
      <View className="flex-row flex-wrap items-center justify-between gap-2 px-4 pb-1 pt-2">
        <Text className="text-xs text-foreground-muted tabular-nums">
          {gt`${{ running: fleet.summary.running }} running · ${{ waiting: waitingCount }} waiting`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: probeOpen }}
          onPress={() => setProbeOpen((value) => !value)}
          className="min-h-11 flex-row items-center gap-1.5 rounded-full px-2 active:bg-subtle"
        >
          <View className={cn("size-2 rounded-full", healthDot)} />
          <Text className="text-xs text-foreground-muted">{healthLabel}</Text>
        </Pressable>
      </View>
      {probeStrip}
      <View className="flex-1 overflow-hidden">
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={fleet.activeRows}
          extraData={{ selectedFleetRowId, rowBusyKey, canAct, canUpdateSettings }}
          keyExtractor={(row) => String(row.threadId)}
          estimatedItemSize={96}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing || (watchdogQuery.isPending && watchdogData != null)}
              onRefresh={refreshAll}
            />
          }
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 12 }}
          ListEmptyComponent={
            <View className="items-center gap-1 px-4 py-8">
              <Text className="text-sm font-t3-medium text-foreground">{gt`No active threads`}</Text>
              <Text className="text-center text-xs text-foreground-muted">
                {gt`Threads ${{ name: props.botName }} supervises appear here.`}
              </Text>
            </View>
          }
          ListFooterComponent={fleetFooter}
          renderItem={({ item: row }) => {
            const expanded = selectedFleetRowId === row.threadId;
            const diagnosisLabel =
              row.faultSummary !== null || row.circuitOpen ? gt`Diagnosis` : gt`Supervision`;
            const firstPr = row.pullRequests[0];
            const prLabel =
              row.pullRequests.length > 0 && firstPr !== undefined
                ? gt`${plural(
                    { count: row.pullRequests.length },
                    {
                      one: part`PR #${{ number: firstPr.number }}`,
                      other: part`${{ count: row.pullRequests.length }} PRs`,
                    },
                  )}`
                : null;
            const delivery = row.delivery;
            const deliveryProvider = delivery?.issue?.provider;
            const deliveryTracker =
              deliveryProvider === "meituan"
                ? gt`ONES`
                : deliveryProvider === "github"
                  ? gt`GitHub`
                  : null;
            const deliveryLabel =
              delivery !== null
                ? delivery.issue !== undefined && deliveryTracker !== null
                  ? `${deliveryTracker} #${delivery.issue.id}`
                  : delivery.title
                : null;
            return (
              <View className="border-b border-border/60 py-2.5">
                <View className="flex-row items-center gap-2">
                  <View
                    className={cn("size-2 shrink-0 rounded-full", FLEET_STATUS_DOT[row.status])}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={row.title}
                    onPress={() => openThread(row.threadId)}
                    className="min-h-11 min-w-0 flex-1 justify-center active:opacity-70"
                  >
                    <Text
                      data-privacy="title"
                      className="text-sm font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {row.title}
                    </Text>
                  </Pressable>
                  {row.canExpand ? (
                    <Button
                      label={expanded ? gt`Hide` : diagnosisLabel}
                      size="inline"
                      tone="text"
                      accessibilityLabel={
                        expanded ? gt`Hide ${{ label: diagnosisLabel }}` : diagnosisLabel
                      }
                      onPress={() => setSelectedFleetRowId(expanded ? null : row.threadId)}
                    />
                  ) : null}
                </View>
                <View className="flex-row flex-wrap items-center gap-1.5 pl-4 pt-0.5">
                  {row.projectTitle !== null ? (
                    <Text
                      data-privacy="project"
                      className="rounded-full bg-secondary px-2 py-0.5 text-2xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {row.projectIsScratch === true ? gt`No project` : row.projectTitle}
                    </Text>
                  ) : null}
                  {prLabel !== null ? (
                    <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                      {prLabel}
                    </Text>
                  ) : null}
                  {deliveryLabel !== null ? (
                    <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                      {deliveryLabel}
                    </Text>
                  ) : null}
                  {row.circuitOpen ? (
                    <Text className="rounded-full bg-danger/20 px-2 py-0.5 text-2xs font-t3-medium text-danger-foreground">
                      {gt`Auto-retry paused`}
                    </Text>
                  ) : null}
                  {row.muted ? (
                    <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                      {gt`Muted`}
                    </Text>
                  ) : null}
                  {row.lane !== null && hasBotSupervisionLaneError(row.lane) ? (
                    <Text className="rounded-full bg-warning/20 px-2 py-0.5 text-2xs font-t3-medium text-warning-foreground">
                      {m(BOT_SUPERVISION_LANE_ERROR_LABEL)}
                    </Text>
                  ) : null}
                </View>
                {expanded ? (
                  <View className="ml-4 mt-2 gap-2 rounded-xl bg-subtle p-3">
                    {row.faultSummary !== null ? (
                      <View className="gap-0.5">
                        <Text className="text-2xs font-t3-medium text-foreground-muted">
                          {gt`Fault diagnosis`}
                        </Text>
                        <Text className="text-xs text-foreground">{row.faultSummary}</Text>
                      </View>
                    ) : row.lastEventSummary !== null ? (
                      <View className="gap-0.5">
                        <Text className="text-2xs font-t3-medium text-foreground-muted">
                          {gt`Latest supervision note`}
                        </Text>
                        <Text className="text-xs text-foreground">{row.lastEventSummary}</Text>
                      </View>
                    ) : row.muted ? (
                      <Text className="text-xs text-foreground-muted">
                        {gt`Auto-retry is muted for this thread.`}
                      </Text>
                    ) : (
                      <Text className="text-xs text-foreground-muted">
                        {gt`No supervision events yet.`}
                      </Text>
                    )}
                    {row.laneExists ? (
                      <FleetLaneGoal environmentId={props.environmentId} threadId={row.threadId} />
                    ) : null}
                    <View className="flex-row flex-wrap items-center gap-2">
                      {row.circuitOpen ? (
                        <>
                          <Button
                            label={gt`Resume & retry`}
                            size="inline"
                            tone="primary"
                            loading={rowBusyKey === `${row.threadId}:reset_circuit`}
                            disabled={rowBusyKey !== null || !canAct}
                            onPress={() =>
                              void runFleetWatchdogAction(
                                row.threadId,
                                "reset_circuit",
                                `${row.threadId}:reset_circuit`,
                              )
                            }
                          />
                          {row.muted ? (
                            <Button
                              label={gt`Unmute`}
                              size="inline"
                              tone="secondary"
                              loading={rowBusyKey === `${row.threadId}:unmute`}
                              disabled={rowBusyKey !== null || !canAct}
                              onPress={() =>
                                void runFleetWatchdogAction(
                                  row.threadId,
                                  "unmute",
                                  `${row.threadId}:unmute`,
                                )
                              }
                            />
                          ) : (
                            <Button
                              label={gt`Mute 1h`}
                              size="inline"
                              tone="secondary"
                              loading={rowBusyKey === `${row.threadId}:mute`}
                              disabled={rowBusyKey !== null || !canAct}
                              onPress={() =>
                                void runFleetWatchdogAction(
                                  row.threadId,
                                  "mute",
                                  `${row.threadId}:mute`,
                                )
                              }
                            />
                          )}
                        </>
                      ) : (
                        <>
                          <Button
                            label={gt`Pause supervision`}
                            size="inline"
                            tone="secondary"
                            loading={rowBusyKey === `${row.threadId}:pause`}
                            disabled={rowBusyKey !== null || !canUpdateSettings}
                            onPress={() =>
                              void updateSupervision(row.threadId, "pause", `${row.threadId}:pause`)
                            }
                          />
                          {row.muted ? (
                            <Button
                              label={gt`Unmute`}
                              size="inline"
                              tone="secondary"
                              loading={rowBusyKey === `${row.threadId}:unmute`}
                              disabled={rowBusyKey !== null || !canAct}
                              onPress={() =>
                                void runFleetWatchdogAction(
                                  row.threadId,
                                  "unmute",
                                  `${row.threadId}:unmute`,
                                )
                              }
                            />
                          ) : null}
                          <Button
                            label={gt`Open thread`}
                            size="inline"
                            tone="text"
                            onPress={() => openThread(row.threadId)}
                          />
                        </>
                      )}
                    </View>
                  </View>
                ) : null}
              </View>
            );
          }}
        />
      </View>
      {todoDock}
    </View>
  );

  const body = (
    <View className="flex-1 bg-screen">
      <View className="mx-4 my-2 flex-row items-center gap-1 rounded-xl border border-border/60 bg-subtle p-1">
        <MissionTabButton
          label={gt`Needs your call`}
          count={needsYou.length}
          selected={props.activeTab === "queue"}
          tone="warning"
          onPress={() => props.onTabChange("queue")}
        />
        <MissionTabButton
          label={gt`Active & deliveries`}
          count={fleet.activeRows.length}
          selected={props.activeTab === "fleet"}
          tone="neutral"
          onPress={() => props.onTabChange("fleet")}
        />
      </View>
      {props.activeTab === "queue" ? queueTab : fleetTab}
    </View>
  );

  if (props.embedded === true) return body;
  return (
    <SheetPane surface="screen">
      <AppBar title={gt`Mission panel`} subtitle={props.botName} />
      {body}
    </SheetPane>
  );
}
