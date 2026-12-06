import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenDetailsInspector?: () => void;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { layout, toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const detailsVisible = props.inspectorMode === "details" && panes.auxiliaryPaneVisible;
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const hasDevin = Boolean(props.cwd && serverConfig?.availableEditors.includes("devin"));
  const baseMenus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);
  const openDevin = async () => {
    if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const result = await openInEditor({
      environmentId,
      input: { cwd: props.cwd, editor: "devin" },
    });
    if (AsyncResult.isFailure(result)) {
      Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
    }
  };
  // Compact phones fit three trailing header slots before crushing the thread title; keep
  // Git and Terminal direct and fold Details/Files into a single More menu there.
  const collapseSecondaryActions =
    !layout.usesSplitView &&
    props.onOpenDetailsInspector !== undefined &&
    Number(props.hasThreadCwd) + Number(hasDevin) + baseMenus.length >= 3;

  const actions: AppBarAction[] = [];
  const menus: AppBarMenu[] = [...baseMenus];
  if (collapseSecondaryActions) {
    const moreItems: AppBarMenuItem[] = [
      {
        id: "thread-details",
        title: detailsVisible ? gt`Close thread details` : gt`Thread details`,
        icon: "info.circle",
        selected: detailsVisible,
        onPress: detailsVisible ? toggleAuxiliaryPane : props.onOpenDetailsInspector,
      },
    ];
    if (props.hasThreadCwd) {
      moreItems.push({
        id: "thread-files",
        title: filesVisible ? gt`Close files` : gt`Files`,
        icon: "folder",
        selected: filesVisible,
        disabled: !props.gitControls.canOpenFiles,
        onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
      });
    }
    if (hasDevin && serverConfig) {
      moreItems.push({
        id: "open-in-devin",
        title: gt`Open in ${{ editor: "Devin" }}`,
        icon: "desktopcomputer",
        subtitle: serverConfig.environment.label,
        disabled: !canOperate,
        onPress: () => void openDevin(),
      });
    }
    const moreMenu: AppBarMenu = {
      title: gt`More actions`,
      icon: "ellipsis",
      separateBackground: false,
      items: moreItems,
    };
    if (Platform.OS === "android") {
      menus.push(moreMenu);
    } else {
      menus.unshift(moreMenu);
    }
  } else {
    if (props.onOpenDetailsInspector) {
      actions.push({
        accessibilityLabel: detailsVisible ? gt`Close thread details` : gt`Open thread details`,
        icon: "info.circle",
        selected: detailsVisible,
        separateBackground: false,
        onPress: detailsVisible ? toggleAuxiliaryPane : props.onOpenDetailsInspector,
      });
    }
    if (props.hasThreadCwd) {
      actions.push({
        accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
        icon: "folder",
        selected: filesVisible,
        disabled: !props.gitControls.canOpenFiles,
        separateBackground: false,
        onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
      });
    }
    if (hasDevin && serverConfig) {
      actions.push({
        accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
        icon: "desktopcomputer",
        subtitle: serverConfig.environment.label,
        overflowOnly: true,
        disabled: !canOperate,
        onPress: () => void openDevin(),
      });
    }
  }

  return (
    <AppBar
      title={props.title}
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
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
}
