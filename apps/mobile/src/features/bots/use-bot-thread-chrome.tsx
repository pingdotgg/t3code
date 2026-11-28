import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { alert } from "../../components/ui/Dialog";
import { BotInspectorPane } from "./BotInspectorPane";
import { useBotThread, useOpenBotConversation } from "./use-bot-platform";

/**
 * What a thread screen adds when the thread is a bot session: one header menu (it fits the
 * folded Duo's narrow bar beside the other actions) and the bot inspector pane. Null otherwise.
 */
export function useBotThreadChrome(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: string | null;
  readonly onOpenInspector: () => void;
}) {
  const gt = useGT();
  const context = useBotThread(input.environmentId, input.threadId);
  const conversation = useOpenBotConversation();
  const [startingSession, setStartingSession] = useState(false);
  if (context === null) return null;
  const startNewSession = async () => {
    setStartingSession(true);
    const failure = await conversation.startSession(context.environmentId, context.bot, {
      replace: true,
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
