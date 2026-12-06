import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { alert } from "../../components/ui/Dialog";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { workspaceUsesColumns } from "../layout/workspace/workspace-tabs-state";
import { botModelLabel, botModelOptions } from "./bot-engines.logic";
import { BotInspectorPane } from "./BotInspectorPane";
import { useBotThread, useMarkBotRead, useOpenBotConversation } from "./use-bot-platform";

/**
 * What a thread screen adds when the thread is a bot session: the bot's own title and subtitle,
 * one header menu (it fits the folded Duo's narrow bar), Back to the Bots list where split view
 * hides Back, and the bot inspector pane. Null otherwise.
 */
export function useBotThreadChrome(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: string | null;
  readonly onOpenInspector: () => void;
}) {
  const gt = useGT();
  const context = useBotThread(input.environmentId, input.threadId);
  const conversation = useOpenBotConversation();
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  const workspace = useWorkspaceTabs();
  const providers = useEnvironmentServerConfig(input.environmentId)?.providers;
  const [startingSession, setStartingSession] = useState(false);
  useMarkBotRead(context);
  if (context === null) return null;
  // A bot chat opened from the Bots tab has no list beside it, so split view must still offer Back.
  const backToBots =
    layout.usesSplitView &&
    workspace != null &&
    !workspaceUsesColumns(workspace.state.selectedTab, workspace.settingsOpen) &&
    navigation.canGoBack()
      ? () => navigation.goBack()
      : undefined;
  const startNewSession = async () => {
    setStartingSession(true);
    const failure = await conversation.startSession(context.environmentId, context.bot, {
      replace: true,
      currentThreadId: context.session.threadId,
    });
    setStartingSession(false);
    if (failure !== null) alert(gt("Couldn't start a new session"), failure);
  };
  const headerMenu: AppBarMenu = {
    title: context.bot.name,
    icon: "face.smiling",
    separateBackground: false,
    items: [
      {
        id: "bot-new-session",
        title: gt("New session"),
        icon: "plus.bubble",
        disabled: startingSession,
        onPress: () => void startNewSession(),
      },
      {
        id: "bot-details",
        title: gt("Bot details"),
        icon: "sidebar.right",
        onPress: input.onOpenInspector,
      },
    ],
  };
  return {
    context,
    title: context.bot.name,
    subtitle:
      context.bot.description.trim() ||
      botModelLabel(context.bot.modelSelection, botModelOptions(providers)) ||
      gt("Default (Claude Haiku)"),
    backToBots,
    headerMenu,
    renderInspector: () => (
      <BotInspectorPane
        context={context}
        startingSession={startingSession}
        onNewSession={() => void startNewSession()}
      />
    ),
  };
}
