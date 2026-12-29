import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { View } from "react-native";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListSnoozePresets,
  threadTitleDeadline,
  threadTitleMenuState,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import * as Dialog from "../../components/ui/Dialog";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { DEFAULT_THREAD_ROW_PERMISSIONS } from "../../state/thread-row-permissions";
import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { environmentThreadShells } from "../../state/threads";
import { useNowAfter } from "../../lib/clock";
import { leaveRemovedThread } from "../../lib/android-workspace-navigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { newThreadOnBranchParams, threadMenuActions, useThreadMenuHandler } from "./thread-menu";
import { useThreadListNow } from "./use-thread-list-now";
import { useCanMoveThreadWorkspace } from "./useThreadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { queuedThreadKeysAtom } from "../../state/use-thread-outbox";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { appBarMenuItemsFromActions } from "../../components/ui/menuActionItems";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

export function ThreadHeader(props: {
  readonly thread?: EnvironmentThreadShell;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly activityMenu?: AppBarMenu | null;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const thread = !denied && serverConfig ? props.thread : undefined;
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const actions = useThreadListActions();
  const leaveThread = ({ environmentId, id }: EnvironmentThreadShell) =>
    leaveRemovedThread(navigation, { environmentId, threadId: id });
  const runMenuAction = useThreadMenuHandler({
    onArchiveThread: (target) =>
      void actions.archiveThread(target).then((archived) => {
        if (archived) leaveThread(target);
      }),
    onDeleteThread: (target) => actions.confirmDeleteThreads([target], () => leaveThread(target)),
    onNewThreadOnBranch: (target) =>
      selectDetail({ name: "Thread", params: newThreadOnBranchParams(target) }),
    onPinThread: actions.pinThread,
    onRegenerateThreadTitle: actions.regenerateThreadTitle,
    onRenameThread: actions.renameThread,
    onSetThreadAutoSettle: actions.setThreadAutoSettle,
    onSettleThread: actions.settleThread,
    onSnoozeThread: actions.snoozeThread,
    onUnpinThread: actions.unpinThread,
    onUnsettleThread: actions.unsettleThread,
    onUnsnoozeThread: actions.unsnoozeThread,
  });
  const permissions = useAtomValue(
    threadRowPermissionsAtom,
    (byEnvironment) => byEnvironment.get(environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS,
  );
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const threadGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom);
  const canMoveWorkspace = useCanMoveThreadWorkspace(environmentId);
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const threadKey = thread ? scopedThreadKey(environmentId, thread.id) : null;
  const queued = useAtomValue(
    queuedThreadKeysAtom,
    (keys) => threadKey !== null && keys.has(threadKey),
  );
  const menuState = thread && threadTitleMenuState(thread, now, queued);
  const presetSettings = listEnvironments.snoozePresetsByEnvironmentId.get(environmentId);
  const snoozePresets =
    menuState?.snoozable && listEnvironments.snoozeEnvironmentIds.has(environmentId)
      ? resolveThreadListSnoozePresets({ secondary: "snooze", now, presets: presetSettings }, m)
      : null;
  const snoozeKey = snoozePresets ? threadKey : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const titleMenu =
    thread && menuState
      ? appBarMenuItemsFromActions(
          threadMenuActions(
            {
              ...permissions,
              thread,
              variant: menuState.variant,
              snoozed: menuState.snoozed,
              snoozePresets,
              settlementSupported: listEnvironments.settlementEnvironmentIds.has(environmentId),
              pinningSupported: listEnvironments.pinningEnvironmentIds.has(environmentId),
              autoSettleOptOutSupported:
                listEnvironments.autoSettleOptOutEnvironmentIds.has(environmentId),
              titleRegenerationSupported:
                listEnvironments.titleRegenerationEnvironmentIds.has(environmentId),
              canMoveWorkspace: canMoveWorkspace && threadCanChangeProject(thread),
              threadGroups,
            },
            m,
          ).filter(({ id }) => id !== "unsnooze" || !menuState.wakesFromCard),
          (id) => {
            if (id === "snooze:custom") setCustomFor(snoozeKey);
            else runMenuAction(thread, id, snoozePresets ?? [], presetSettings);
          },
        ).map((item) =>
          // Android closes the menu when an id changes, as it must for another thread or date.
          "items" in item
            ? { ...item, id: `${threadKey}:${new Date(now).toDateString()}:${item.id}` }
            : item,
        )
      : [];
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const barActions: AppBarAction[] = [];
  if (props.hasThreadCwd) {
    barActions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    barActions.push({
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
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, atomCommandFailureMessage(result, m));
        }
      },
    });
  }
  const threadMenu =
    gitMenu && props.activityMenu
      ? { ...gitMenu, items: [...props.activityMenu.items, ...gitMenu.items] }
      : (gitMenu ?? props.activityMenu);
  const menus = [threadMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu != null);

  const bar = (
    <AppBar
      title={props.title}
      titleMenu={{ items: titleMenu, paneWidth: panes.contentPaneWidth }}
      subtitle={props.subtitle}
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
      actions={barActions}
      menus={menus}
      hideBottomBorder
    />
  );
  if (!thread || !customFor || customFor !== snoozeKey) return bar;
  return (
    <>
      {bar}
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          onClose={() => setCustomFor(null)}
          onSnooze={(until) => void actions.snoozeThread(thread, until)}
        />
      </View>
    </>
  );
}
