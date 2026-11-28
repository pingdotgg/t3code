import { useGT, useMessages } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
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
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
  // BEGIN LILBOT-HOOK: bot-thread
  readonly extraMenus?: ReadonlyArray<AppBarMenu>;
  /** A bot chat: no files, git, terminal or new-task controls. */
  readonly botMode?: boolean;
  /** Back to the Bots list where split view would otherwise hide Back. */
  readonly onBackToBots?: () => void;
  // END LILBOT-HOOK
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = props.hasThreadCwd
    ? [
        {
          accessibilityLabel: filesVisible ? gt("Close files") : gt("Open files"),
          icon: "folder",
          selected: filesVisible,
          disabled: !props.gitControls.canOpenFiles,
          separateBackground: false,
          onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
        },
      ]
    : [];
  // LILBOT-HOOK: bot-thread
  const menus = [
    ...(props.extraMenus ?? []),
    ...(props.botMode ? [] : [gitMenu, terminalMenu]),
  ].filter((menu): menu is AppBarMenu => menu !== null);

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      onBackToList={goBack}
      // LILBOT-HOOK: bot-thread
      onCompose={props.draft || props.botMode ? undefined : startNewTask}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt("Return to chat"),
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : // LILBOT-HOOK: bot-thread
            props.onBackToBots
            ? {
                accessibilityLabel: gt("Back to Bots"),
                icon: "chevron.left",
                onPress: props.onBackToBots,
              }
            : undefined
      }
      // LILBOT-HOOK: bot-thread
      actions={props.botMode ? [] : actions}
      menus={menus}
      hideBottomBorder
    />
  );
}
