import { useAtomValue } from "@effect/atom-react";
import { resolveBotEnvironmentSwitcherStatus } from "@t3tools/client-runtime/bot";
import {
  partitionBotRouterInboxItems,
  reconcileBotRouterOverviewWithShells,
  resolveBotHeaderBadgeState,
  summarizeBotSupervisionLanes,
} from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { effectiveBotName, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import {
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { View } from "react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  setPreferredBotEnvironmentId,
  useActiveBotName,
  useActiveBotPendingCount,
  useActiveBotTarget,
  useActiveBotTargets,
  useBotEnvironmentSnapshot,
  usePreferredBotEnvironmentId,
  useWorkspaceBotEnvironmentId,
} from "../../state/bot";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadSelectionOverrideContext } from "../../state/use-thread-selection";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadRouteScreen, type BotTabChromeProps } from "../threads/ThreadRouteScreen";
import type { BotEnvironmentHeaderOption } from "./botEnvironmentHeader.types";
import { useBotEnvironmentHeaderChrome } from "./useBotEnvironmentHeaderChrome";
import { BotMemorySheet } from "./BotMemorySheet";
import { BotMissionInspector, type BotMissionTab } from "./BotMissionInspector";
import { BotQueueBanner, useBotQueueSummary } from "./BotQueueBanner";
import {
  mobileWechatHeader,
  reconcilePinnedBotTarget,
  type ActiveBotTarget,
  type MobileWechatStatus,
} from "./bot.logic";

const FALSE_PERMISSION_ATOM = Atom.make(false);

const WECHAT_STATUS_ICONS: Readonly<Record<MobileWechatStatus, AppSymbolName>> = {
  paused: "pause",
  "not-bound": "link",
  connected: "checkmark.circle.fill",
  "awaiting-activation": "clock",
  offline: "exclamationmark.triangle",
};

export function BotRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const goBack = useAndroidWorkspaceBack();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const tabActive = tabActivity?.active ?? true;
  const botTargets = useActiveBotTargets();
  const resolvedActiveTarget = useActiveBotTarget();
  const preferredEnvironmentId = usePreferredBotEnvironmentId();
  const workspaceEnvironmentId = useWorkspaceBotEnvironmentId();
  // An explicit route param (deep link or thread push) names a host that may open while offline,
  // unless the reader switches hosts inside this screen.
  const routeEnvironmentId = route.params?.environmentId ?? null;
  const [manualOverride, setManualOverride] = useState<{
    readonly forRouteEnvironmentId: EnvironmentId | null;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const overriddenOffRoute =
    manualOverride !== null &&
    manualOverride.forRouteEnvironmentId === routeEnvironmentId &&
    manualOverride.environmentId !== routeEnvironmentId;
  const explicitEnvironment = useBotEnvironmentSnapshot(routeEnvironmentId);
  const explicitTarget =
    routeEnvironmentId !== null &&
    !overriddenOffRoute &&
    explicitEnvironment?.present === true &&
    explicitEnvironment.config?.settings.botEnabled === true
      ? {
          environmentId: routeEnvironmentId,
          label: explicitEnvironment.config.environment.label,
          settings: explicitEnvironment.config.settings,
        }
      : null;
  const [pinnedState, setPinnedState] = useState<{
    readonly target: ActiveBotTarget | null;
    readonly preferredEnvironmentId: EnvironmentId | null;
    readonly workspaceEnvironmentId: EnvironmentId | null | undefined;
    readonly routeEnvironmentId: EnvironmentId | null;
  }>(() => ({
    target: explicitTarget ?? resolvedActiveTarget,
    preferredEnvironmentId,
    workspaceEnvironmentId,
    routeEnvironmentId,
  }));
  const pinnedEnvironment = useBotEnvironmentSnapshot(pinnedState.target?.environmentId ?? null);
  const selectionChanged =
    preferredEnvironmentId !== pinnedState.preferredEnvironmentId ||
    workspaceEnvironmentId !== pinnedState.workspaceEnvironmentId ||
    routeEnvironmentId !== pinnedState.routeEnvironmentId;
  const activeTarget = reconcilePinnedBotTarget({
    pinned: pinnedState.target,
    pinnedEnvironment,
    activeTarget: resolvedActiveTarget,
    explicitTarget,
    selectionChanged,
  });
  if (
    activeTarget !== pinnedState.target ||
    preferredEnvironmentId !== pinnedState.preferredEnvironmentId ||
    workspaceEnvironmentId !== pinnedState.workspaceEnvironmentId ||
    routeEnvironmentId !== pinnedState.routeEnvironmentId
  ) {
    setPinnedState({
      target: activeTarget,
      preferredEnvironmentId,
      workspaceEnvironmentId,
      routeEnvironmentId,
    });
  }
  const fallbackBotName = useActiveBotName();
  const botName =
    activeTarget !== null ? effectiveBotName(activeTarget.settings.botName) : fallbackBotName;

  const activeEnvironmentId = activeTarget?.environmentId ?? null;
  const fallbackPendingCount = useActiveBotPendingCount(activeEnvironmentId);
  const activeEnvironment = useBotEnvironmentSnapshot(activeEnvironmentId);
  const activeConnectionState = activeEnvironment?.connectionState ?? null;
  const wechatEnabled = activeTarget?.settings.botWechatEnabled === true;
  const retryEnvironment = useRetryEnvironment();
  const threadShells = useQuietThreadShells(!headerOnly);
  const overviewQuery = useEnvironmentQuery(
    !headerOnly && activeEnvironmentId !== null && activeConnectionState === "connected"
      ? serverEnvironment.botRouterOverview({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );
  const reconciledOverview =
    activeEnvironmentId !== null && overviewQuery.data !== null
      ? reconcileBotRouterOverviewWithShells(overviewQuery.data, activeEnvironmentId, threadShells)
      : null;
  const overviewBuckets =
    reconciledOverview !== null
      ? partitionBotRouterInboxItems(reconciledOverview.inboxItems)
      : null;
  const overviewLanes =
    reconciledOverview !== null && Array.isArray(reconciledOverview.lanes)
      ? summarizeBotSupervisionLanes(reconciledOverview.lanes)
      : null;
  const pendingCount =
    overviewBuckets !== null ? overviewBuckets.needsYou.length : fallbackPendingCount;
  const overviewHasDanger =
    (overviewBuckets !== null && resolveBotHeaderBadgeState(overviewBuckets).danger) ||
    (overviewLanes !== null && overviewLanes.failedCount > 0);

  const canEnsureBot = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_PERMISSION_ATOM
      : serverEnvironment.ensureBot.permissionAtom(activeEnvironmentId),
  );
  const canMutateWechat = useAtomValue(
    activeEnvironmentId === null
      ? FALSE_PERMISSION_ATOM
      : serverEnvironment.mutateWechat.permissionAtom(activeEnvironmentId),
  );

  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const wechatQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && wechatEnabled && canMutateWechat && !headerOnly
      ? serverEnvironment.wechat({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );

  const [ensuredState, setEnsuredState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [ensureFailure, setEnsureFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly error: string | null;
  } | null>(null);
  const ensuringEnvRef = useRef<EnvironmentId | null>(null);
  const [wechatBusy, setWechatBusy] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);

  const configuredThreadId = activeTarget?.settings.botThreadId ?? null;
  const effectiveEnsuredId =
    ensuredState !== null &&
    ensuredState.environmentId === activeEnvironmentId &&
    ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const candidateThreadId = effectiveEnsuredId ?? configuredThreadId;
  const candidateThreadRef =
    activeEnvironmentId !== null && candidateThreadId !== null
      ? scopeThreadRef(activeEnvironmentId, candidateThreadId)
      : null;
  const existingShell = useQuietThreadShell(candidateThreadRef);
  // An archived or settled thread shell cannot host the assistant; once ensureBot confirms a live
  // thread, ThreadRouteScreen can hydrate from projection even outside the bounded shell window.
  const shellBlocked =
    existingShell !== null &&
    (existingShell.archivedAt !== null || existingShell.settledOverride === "settled");
  const shellReady =
    candidateThreadId !== null &&
    !shellBlocked &&
    (existingShell !== null || effectiveEnsuredId !== null);
  const activeThreadId: ThreadId | null = candidateThreadId;

  const runEnsure = useEffectEvent((environmentId: EnvironmentId) => {
    if (ensuringEnvRef.current === environmentId) return;
    ensuringEnvRef.current = environmentId;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (ensuringEnvRef.current === environmentId) {
        ensuringEnvRef.current = null;
      }
      if (result._tag === "Success") {
        setEnsuredState({
          environmentId,
          forConfiguredId: configuredThreadId,
          threadId: result.value.threadId,
        });
        setEnsureFailure(null);
        return;
      }
      if (isAtomCommandInterrupted(result)) {
        return;
      }
      setEnsureFailure({
        environmentId,
        error:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      });
    });
  });

  const needsEnsure =
    !headerOnly &&
    tabActive &&
    activeEnvironmentId !== null &&
    activeConnectionState === "connected" &&
    !shellReady &&
    canEnsureBot &&
    ensureFailure?.environmentId !== activeEnvironmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates or loads the active environment's persistent Bot thread when missing
  useEffect(() => {
    if (!needsEnsure || activeEnvironmentId === null) return;
    runEnsure(activeEnvironmentId);
  }, [activeEnvironmentId, needsEnsure]);

  const wechatState = wechatQuery.data;
  const wechatPaired = Boolean(wechatState?.botId);
  const wechatBoundToBot =
    wechatPaired &&
    (wechatState?.threadId === null ||
      (activeThreadId !== null && wechatState?.threadId === activeThreadId));

  const handleWechatPress = async () => {
    if (activeEnvironmentId === null || wechatBusy) return;
    if (!canMutateWechat || !wechatPaired || !wechatState?.botId) {
      navigation.dispatch(
        StackActions.push("SettingsSharingAccess", { environmentId: activeEnvironmentId }),
      );
      return;
    }
    if (wechatBoundToBot) {
      navigation.dispatch(
        StackActions.push("SettingsSharingAccess", { environmentId: activeEnvironmentId }),
      );
      return;
    }
    let targetThreadId = activeThreadId;
    setWechatBusy(true);
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setWechatBusy(false);
        Dialog.alert(gt`Could not bind WeChat`, gt`Permission required to start the assistant.`);
        return;
      }
      const ensured = await ensureBot({ environmentId: activeEnvironmentId, input: {} });
      if (ensured._tag !== "Success") {
        setWechatBusy(false);
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not bind WeChat`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
      setEnsuredState({
        environmentId: activeEnvironmentId,
        forConfiguredId: configuredThreadId,
        threadId: targetThreadId,
      });
    }
    const result = await mutateWechat({
      environmentId: activeEnvironmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: true,
        pushAllThreads: wechatState.pushAllThreads,
      },
    });
    setWechatBusy(false);
    if (result._tag === "Success") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Dialog.alert(gt`WeChat bound`, gt`WeChat is now bound to ${{ name: botName }}.`);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not bind WeChat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  const handleToggleWechat = async () => {
    if (activeEnvironmentId === null || wechatState === null || wechatBusy || !canMutateWechat) {
      return;
    }
    setWechatBusy(true);
    const result = await mutateWechat({
      environmentId: activeEnvironmentId,
      input: { type: "enabled", enabled: !wechatState.enabled },
    });
    setWechatBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update WeChat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  const handleOpenSettings = () => {
    navigation.dispatch(
      StackActions.push("SettingsBot", {
        environmentId: activeEnvironmentId ?? undefined,
      }),
    );
  };

  const handleOpenSupervision = () => {
    if (activeEnvironmentId === null) return;
    navigation.dispatch(
      StackActions.push("BotSupervision", {
        environmentId: activeEnvironmentId,
        botName,
      }),
    );
  };

  const wechatHeader = mobileWechatHeader({
    wechatEnabled,
    canMutateWechat,
    boundToBot: wechatBoundToBot,
    state: wechatState,
  });
  const wechatStatus = (status: MobileWechatStatus): string => {
    switch (status) {
      case "paused":
        return gt`WeChat paused`;
      case "not-bound":
        return gt`WeChat not bound`;
      case "connected":
        return gt`WeChat connected`;
      case "awaiting-activation":
        return gt`WeChat awaiting activation`;
      case "offline":
        return gt`WeChat offline`;
    }
  };
  const wechatStatusLabel =
    wechatHeader.kind === "status" ? wechatStatus(wechatHeader.status) : null;

  const menus: AppBarMenu[] = [];
  const menuTargets =
    activeTarget !== null &&
    !botTargets.some((target) => target.environmentId === activeTarget.environmentId)
      ? [activeTarget, ...botTargets]
      : botTargets;
  const handleSelectEnvironment = (targetEnvironmentId: EnvironmentId) => {
    const target = menuTargets.find((candidate) => candidate.environmentId === targetEnvironmentId);
    if (!target || target.environmentId === activeTarget?.environmentId) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setManualOverride({
      forRouteEnvironmentId: routeEnvironmentId,
      environmentId: target.environmentId,
    });
    setPinnedState({
      target,
      preferredEnvironmentId: target.environmentId,
      workspaceEnvironmentId,
      routeEnvironmentId,
    });
    setPreferredBotEnvironmentId(target.environmentId);
  };
  const selectEnvironmentRef = useRef(handleSelectEnvironment);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps retained iOS Toolbar.Custom pill callbacks bound to the latest selection handler
  useLayoutEffect(() => {
    selectEnvironmentRef.current = handleSelectEnvironment;
  });
  const selectEnvironmentFromHeader = useCallback((targetEnvironmentId: EnvironmentId) => {
    selectEnvironmentRef.current(targetEnvironmentId);
  }, []);
  const switcherItems: BotEnvironmentHeaderOption[] =
    menuTargets.length > 1 && activeTarget !== null
      ? menuTargets.map((target) => {
          const isCurrent = target.environmentId === activeTarget.environmentId;
          const connected =
            !isCurrent || activeConnectionState === null || activeConnectionState === "connected";
          return {
            environmentId: target.environmentId,
            label: target.label,
            botName: effectiveBotName(target.settings.botName),
            status: resolveBotEnvironmentSwitcherStatus({
              environmentId: target.environmentId,
              settings: target.settings,
              threads: threadShells,
              connected,
              ...(isCurrent
                ? {
                    overviewPendingCount: pendingCount,
                    overviewHasDanger,
                  }
                : {}),
            }),
          };
        })
      : [];
  const headerChrome = useBotEnvironmentHeaderChrome({
    title: botName,
    items: switcherItems,
    activeEnvironmentId: activeTarget?.environmentId ?? null,
    active: tabActive && !headerOnly,
    onSelectEnvironment: selectEnvironmentFromHeader,
  });
  if (wechatHeader.kind === "status" && wechatState !== null && activeEnvironmentId !== null) {
    menus.push({
      title: gt`WeChat`,
      icon: WECHAT_STATUS_ICONS[wechatHeader.status],
      status: wechatStatus(wechatHeader.status),
      items: [
        ...(!wechatBoundToBot
          ? [
              {
                id: "bind",
                title: gt`Bind WeChat to ${{ name: botName }}`,
                onPress: () => void handleWechatPress(),
              },
            ]
          : []),
        {
          id: "enabled",
          title: wechatState.enabled ? gt`Pause WeChat` : gt`Resume WeChat`,
          onPress: () => void handleToggleWechat(),
        },
        {
          id: "manage",
          title: gt`Manage WeChat`,
          onPress: () =>
            navigation.dispatch(
              StackActions.push("SettingsSharingAccess", {
                environmentId: activeEnvironmentId,
              }),
            ),
        },
      ],
    });
  }
  const moreItems: AppBarMenuItem[] = [
    ...(activeEnvironmentId !== null
      ? [
          {
            id: "memory",
            title: gt`Memory & instructions`,
            icon: "doc.text",
            onPress: () => setMemoryOpen(true),
          } satisfies AppBarMenuItem,
        ]
      : []),
    {
      id: "settings",
      title: gt`Bot settings`,
      icon: "slider.horizontal.3",
      onPress: handleOpenSettings,
    },
    ...(activeEnvironmentId !== null
      ? [
          {
            id: "supervision",
            title: gt`Supervision`,
            icon: "exclamationmark.shield",
            onPress: handleOpenSupervision,
          } satisfies AppBarMenuItem,
        ]
      : []),
  ];
  menus.push({
    title: gt`More`,
    icon: "ellipsis",
    items: moreItems,
  });

  const actions: AppBarAction[] = [
    ...(wechatHeader.kind === "connect" && activeEnvironmentId !== null
      ? [
          {
            accessibilityLabel: gt`Connect WeChat`,
            icon: "qrcode.viewfinder" as const,
            separateBackground: false,
            onPress: () => void handleWechatPress(),
          },
        ]
      : []),
    ...(activeEnvironmentId !== null && (headerOnly || (shellReady && activeThreadId !== null))
      ? [
          {
            accessibilityLabel: gt`Mission panel`,
            icon: "sidebar.right" as const,
            separateBackground: false,
            onPress: showInspector,
          },
        ]
      : []),
  ];

  const pendingLabel =
    pendingCount > 0
      ? gt`${plural(
          { count: pendingCount },
          {
            one: part`${{ count: pendingCount }} needs your call`,
            other: part`${{ count: pendingCount }} need your call`,
          },
        )}`
      : null;
  const subtitleParts = [wechatStatusLabel, pendingLabel].filter(
    (part): part is string => part !== null,
  );
  const botChrome: BotTabChromeProps = {
    title: botName,
    subtitle: subtitleParts.length > 0 ? subtitleParts.join(" · ") : null,
    renderTitleContent: headerChrome.renderTitleContent,
    pillMenu: headerChrome.pillMenu,
    actions: headerChrome.actionsOverride ?? actions,
    menus: headerChrome.menusOverride ?? menus,
  };
  const memorySheet =
    memoryOpen && activeEnvironmentId !== null ? (
      <BotMemorySheet
        environmentId={activeEnvironmentId}
        botCustomInstructions={activeTarget?.settings.botCustomInstructions ?? ""}
        onClose={() => setMemoryOpen(false)}
      />
    ) : null;

  if (headerOnly) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          titleContent={botChrome.renderTitleContent?.(botChrome.subtitle ?? null)}
          pillMenu={botChrome.pillMenu}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          onBackToList={goBack}
          hideBottomBorder
        />
        {memorySheet}
      </View>
    );
  }

  if (activeTarget === null || activeEnvironmentId === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={botChrome.title}
          actions={botChrome.actions}
          onBackToList={goBack}
          hideBottomBorder
        />
        <ScreenContent surface="screen">
          <View className="flex-1 items-center justify-center px-8">
            <EmptyState
              icon="cat"
              title={gt`Assistant unavailable`}
              detail={gt`Enable Bot on a connected environment in Bot settings.`}
              action={
                <Button
                  label={gt`Open settings`}
                  onPress={() => navigation.dispatch(StackActions.push("SettingsBot"))}
                />
              }
            />
          </View>
        </ScreenContent>
      </View>
    );
  }

  if (!shellReady || activeThreadId === null) {
    const failed = ensureFailure?.environmentId === activeEnvironmentId;
    const connecting =
      activeConnectionState === "connecting" || activeConnectionState === "reconnecting";
    const offline = activeConnectionState !== null && activeConnectionState !== "connected";
    return (
      <View className="flex-1 bg-screen android:bg-header">
        <AppBar
          title={botChrome.title}
          titleContent={botChrome.renderTitleContent?.(botChrome.subtitle ?? null)}
          pillMenu={botChrome.pillMenu}
          subtitle={botChrome.subtitle}
          actions={botChrome.actions}
          menus={botChrome.menus}
          onBackToList={goBack}
          hideBottomBorder
        />
        <ScreenContent surface="screen">
          {failed ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon="exclamationmark.triangle"
                title={gt`Could not open ${{ name: botName }}`}
                detail={ensureFailure.error ?? gt`Try again in a moment.`}
                action={
                  <Button
                    label={gt`Retry`}
                    disabled={!canEnsureBot}
                    onPress={() => {
                      setEnsureFailure(null);
                      runEnsure(activeEnvironmentId);
                    }}
                  />
                }
              />
            </View>
          ) : offline ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon={connecting ? "clock" : "wifi.slash"}
                title={
                  connecting
                    ? gt`Connecting to ${{ environment: activeTarget.label }}`
                    : gt`Can't reach ${{ environment: activeTarget.label }}`
                }
                detail={gt`Your assistant opens once the connection returns.`}
                action={
                  <Button
                    label={gt`Reconnect`}
                    onPress={() => retryEnvironment(activeEnvironmentId)}
                  />
                }
              />
            </View>
          ) : !canEnsureBot ? (
            <View className="flex-1 items-center justify-center px-8">
              <EmptyState
                icon="exclamationmark.triangle"
                title={gt`${{ name: botName }} is unavailable`}
                detail={gt`This connection does not have permission to start Bot on this environment.`}
              />
            </View>
          ) : (
            <LoadingScreen
              message={gt`Starting ${{ name: botName }}…`}
              messagePlacement="above-spinner"
              embedded
            />
          )}
        </ScreenContent>
        {memorySheet}
      </View>
    );
  }

  const routeParams = {
    environmentId: String(activeEnvironmentId),
    threadId: String(activeThreadId),
  };

  return (
    <ThreadSelectionOverrideContext value={routeParams}>
      <BotTabThreadScreen
        key={String(activeEnvironmentId)}
        environmentId={activeEnvironmentId}
        threadId={activeThreadId}
        botName={botName}
        active={tabActive}
        botChrome={botChrome}
        routeParams={routeParams}
      />
      {memorySheet}
    </ThreadSelectionOverrideContext>
  );
}

/**
 * The live Bot thread plus the Mission Panel inspector. Split out so the inbox hooks only
 * subscribe while an environment is actually open.
 */
export function BotTabThreadScreen({
  environmentId,
  threadId,
  botName,
  active,
  botChrome,
  routeParams,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botName: string;
  readonly active: boolean;
  readonly botChrome: BotTabChromeProps;
  readonly routeParams: { readonly environmentId: string; readonly threadId: string };
}) {
  const navigation = useNavigation();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const [activeTab, setActiveTab] = useState<BotMissionTab>("queue");
  const queueSummary = useBotQueueSummary(environmentId, active);
  const openThread = useCallback(
    (targetThreadId: ThreadId) => {
      navigation.dispatch(StackActions.push("Thread", { environmentId, threadId: targetThreadId }));
    },
    [environmentId, navigation],
  );
  const inspectorContent = useMemo(
    () => ({
      active: "mission",
      panes: [
        {
          key: "mission",
          render: () => (
            <BotMissionInspector
              environmentId={environmentId}
              botName={botName}
              activeTab={activeTab}
              onTabChange={setActiveTab}
              onOpenThread={openThread}
              currentThreadId={threadId}
            />
          ),
        },
      ],
    }),
    [activeTab, botName, environmentId, openThread, threadId],
  );
  const topBanner =
    queueSummary.count > 0 ? (
      <BotQueueBanner
        count={queueSummary.count}
        firstTitle={queueSummary.firstTitle}
        onPress={() => {
          setActiveTab("queue");
          showInspector();
        }}
      />
    ) : undefined;
  return (
    <>
      <Inspector content={inspectorContent} />
      <ThreadRouteScreen
        botTab={{ ...botChrome, feedFooter: null, topBanner }}
        route={{ params: routeParams }}
      />
    </>
  );
}
