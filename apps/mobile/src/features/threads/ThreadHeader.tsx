import { useGT, useMessages } from "gt-react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { Platform } from "react-native";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import { Toolbar } from "../../components/ui/Toolbar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { useNowMinuteMs } from "../../lib/clock";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { selectModelHeaderUsageWindow } from "../usage/modelHeaderUsage";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import { ThreadHeaderUsageRing } from "./ThreadHeaderUsageRing";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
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
  const goBack = useWorkspaceBackNavigation();
  const { layout, toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const usage = selectModelHeaderUsageWindow(props.providers, props.modelSelection, now);
  const usageRing = usage ? (
    <ThreadHeaderUsageRing
      percent={usage.percent}
      windowLabel={usage.windowLabel}
      onPress={() => navigation.dispatch(StackActions.push("SettingsUsage", { tab: "limits" }))}
    />
  ) : null;
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const workspaceItem =
    !props.draft && props.gitControls.environmentId && props.gitControls.threadId
      ? {
          id: "workspace",
          title: gt`Workspace`,
          icon: "square.grid.2x2",
          onPress: () =>
            navigation.navigate("ThreadWorkspaceOverview", {
              environmentId: props.gitControls.environmentId,
              threadId: props.gitControls.threadId,
            }),
        }
      : null;
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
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
  const splitGitMenu = workspaceItem
    ? { ...gitMenu, items: [...gitMenu.items, workspaceItem] }
    : gitMenu;
  const splitMenus = terminalMenu ? [splitGitMenu, terminalMenu] : [splitGitMenu];
  const compactMenu: AppBarMenu = {
    title: gt`More actions`,
    icon: "ellipsis",
    separateBackground: usageRing === null,
    items: [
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

  return (
    <AppBar
      title={props.title}
      compactTitle
      subtitle={props.subtitle}
      onBackToList={goBack}
      onCompose={props.draft ? undefined : startNewTask}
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
      trailing={
        usageRing ? (
          Platform.OS === "ios" ? (
            <Toolbar.Custom>{usageRing}</Toolbar.Custom>
          ) : (
            usageRing
          )
        ) : undefined
      }
      hideBottomBorder
    />
  );
}
