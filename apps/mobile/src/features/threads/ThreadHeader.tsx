import { useGT, useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  type ModelSelection,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { use, useEffect } from "react";
import { Platform } from "react-native";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import * as Dialog from "../../components/ui/Dialog";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";

import { AppBar } from "../../components/ui/AppBar";
import { Toolbar } from "../../components/ui/Toolbar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useNowMinuteMs } from "../../lib/clock";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import {
  needsModelHeaderUsageRefresh,
  selectModelHeaderUsageWindow,
} from "../usage/modelHeaderUsage";
import { refreshEnvironmentLimits } from "../usage/usageLimitsRefresh";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import { ThreadHeaderTitle } from "./ThreadHeaderTitle";
import { ThreadHeaderUsageRing } from "./ThreadHeaderUsageRing";
import { openUsageLimitsQuickSheet } from "../usage/usageLimitsQuickSheet.halo";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly environmentLabel?: string | null | undefined;
  readonly projectTitle?: string | null | undefined;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly onPressTitle?: (() => void) | undefined;
  readonly titleAccessibilityHint?: string | undefined;
  readonly extraMenuItems?: ReadonlyArray<AppBarMenuItem> | undefined;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const m = useMessages();
  const now = useNowMinuteMs();
  const registry = use(RegistryContext);
  const goBack = useWorkspaceBackNavigation();
  const { layout, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const environmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const isConnected = environmentRuntime?.connectionState === "connected";
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const hiddenUsageLimitWindows = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.hiddenUsageLimitWindows
    : undefined;
  const hiddenWindows =
    hiddenUsageLimitWindows && hiddenUsageLimitWindows.length > 0
      ? new Set(hiddenUsageLimitWindows)
      : undefined;
  const effectiveProviders = props.providers ?? serverConfig?.providers;
  const effectiveUsageLimitSources = props.usageLimitSources ?? serverConfig?.usageLimitSources;
  const usage = selectModelHeaderUsageWindow(effectiveProviders, props.modelSelection, now, {
    usageLimitSources: effectiveUsageLimitSources,
    hiddenWindows,
  });
  const refreshMinute = needsModelHeaderUsageRefresh(
    effectiveProviders,
    props.modelSelection,
    now,
    { usageLimitSources: effectiveUsageLimitSources, hiddenWindows },
  )
    ? now
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches missing or expired usage limits when a thread opens so the header usage ring stays populated
  useEffect(() => {
    if (!isConnected || refreshMinute === null || !props.gitControls.environmentId) return;
    void refreshEnvironmentLimits(registry, environmentId, { automatic: true });
  }, [environmentId, isConnected, refreshMinute, props.gitControls.environmentId, registry]);

  const usageRing = (
    <ThreadHeaderUsageRing
      percent={usage?.percent ?? null}
      windowLabel={usage?.windowLabel}
      driver={usage?.driver}
      onPress={() => openUsageLimitsQuickSheet(navigation)}
    />
  );
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const openWorkspaceOverview =
    !props.draft && props.gitControls.environmentId && props.gitControls.threadId
      ? () =>
          navigation.navigate("ThreadWorkspaceOverview", {
            environmentId: props.gitControls.environmentId,
            threadId: props.gitControls.threadId,
          })
      : undefined;
  const workspaceItem = openWorkspaceOverview
    ? {
        id: "workspace",
        title: gt`Workspace`,
        icon: "square.grid.2x2",
        onPress: openWorkspaceOverview,
      }
    : null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = props.hasThreadCwd
    ? [
        {
          accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
          icon: "folder",
          selected: filesVisible,
          disabled: !props.gitControls.canOpenFiles,
          separateBackground: false,
          onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
        },
      ]
    : [];
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  const menus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);
  const extraMenuItems = props.extraMenuItems ?? [];
  const splitGitMenu =
    extraMenuItems.length > 0 || workspaceItem
      ? {
          ...gitMenu,
          items: [...extraMenuItems, ...gitMenu.items, ...(workspaceItem ? [workspaceItem] : [])],
        }
      : gitMenu;
  const splitMenus = terminalMenu ? [splitGitMenu, terminalMenu] : [splitGitMenu];
  const compactMenu: AppBarMenu = {
    title: gt`More actions`,
    icon: "ellipsis",
    separateBackground: true,
    items: [
      ...extraMenuItems,
      ...(workspaceItem ? [workspaceItem] : []),
      ...actions.map((action) => ({
        id: action.accessibilityLabel,
        title: action.accessibilityLabel,
        icon: String(action.icon),
        subtitle: action.subtitle,
        disabled: action.disabled,
        selected: action.selected,
        onPress: action.onPress,
      })),
      ...menus.map((menu) => ({
        id: menu.title,
        title: menu.title,
        icon: String(menu.icon),
        items: menu.items,
      })),
    ],
  };

  const branchName = props.gitControls.currentBranch ?? null;
  const titleOnPress = props.onPressTitle ?? openWorkspaceOverview;
  const titleAccessibilityHint = props.onPressTitle
    ? props.titleAccessibilityHint
    : openWorkspaceOverview
      ? gt`Opens workspace details`
      : undefined;
  const headerTitle = (
    <ThreadHeaderTitle
      title={props.title}
      statusSubtitle={props.subtitle || null}
      statusAccent={props.subtitleAccent === true}
      environmentLabel={props.environmentLabel}
      projectTitle={props.projectTitle}
      branchName={branchName}
      isConnected={isConnected}
      onPress={titleOnPress}
      accessibilityHint={titleAccessibilityHint}
    />
  );

  return (
    <AppBar
      title={props.title}
      titleContent={headerTitle}
      compactTitle
      subtitle={props.subtitle}
      optionsVersion={[
        props.title,
        props.subtitle,
        props.subtitleAccent === true,
        props.environmentLabel ?? null,
        props.projectTitle ?? null,
        branchName,
        isConnected,
        usage?.percent ?? null,
        usage?.windowLabel ?? null,
        usage?.driver ?? null,
        titleOnPress !== undefined,
      ]}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={layout.usesSplitView ? actions : undefined}
      menus={layout.usesSplitView ? splitMenus : [compactMenu]}
      trailingBeforeMenus={Platform.OS === "ios" ? undefined : usageRing}
      // iOS lays out trailing bar items right to left, so after the menu puts the ring to its left.
      trailing={
        usageRing && Platform.OS === "ios" ? (
          <Toolbar.Custom>{usageRing}</Toolbar.Custom>
        ) : undefined
      }
      hideBottomBorder
    />
  );
}
