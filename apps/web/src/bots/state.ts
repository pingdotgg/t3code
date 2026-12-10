import { useAtomValue } from "@effect/atom-react";
import {
  isBotConversationThread,
  type BotId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";

import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export const primaryBotsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.list({ environmentId, input: {} })) : null;
});

export const inboxEnvironment = botEnvironment.inbox;

export const primaryInboxPendingCountAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(inboxEnvironment.pendingCount({ environmentId, input: {} })) : null;
});

type DialogView = "manage" | "activity" | "conversation" | "new";
export const botDialog = Atom.make<{
  view: DialogView;
  botId: BotId | undefined;
  templateId: string | undefined;
  environmentId?: EnvironmentId;
  tab?: "home";
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("bots:dialog"));

export function openBotDialog(
  view: DialogView,
  options?: { botId?: BotId; templateId?: string; environmentId?: EnvironmentId; tab?: "home" },
) {
  appAtomRegistry.set(botDialog, {
    view,
    ...options,
    botId: options?.botId,
    templateId: options?.templateId,
  });
}

export const closeBotDialog = () => appAtomRegistry.set(botDialog, null);

const noBots = Atom.make(null);

export function useBotConversation(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectId?: ProjectId,
) {
  const isConversation = isBotConversationThread(threadId);
  const bots = useAtomValue(
    isConversation ? botEnvironment.list({ environmentId, input: {} }) : noBots,
  );
  const loaded = bots !== null && AsyncResult.isSuccess(bots);
  const bot = loaded
    ? bots.value.find((candidate) =>
        projectId === undefined
          ? candidate.conversationThreadId === threadId
          : candidate.homeProjectId === projectId,
      )
    : undefined;
  return { isConversation, bot, deleted: loaded && bot === undefined };
}

export function useOpenBotConversation(environmentId: EnvironmentId | null) {
  const navigate = useNavigate();
  const open = useAtomCommand(botEnvironment.openConversation);
  const canOpen = useAtomValue(
    environmentId ? botEnvironment.openConversation.permissionAtom(environmentId) : noBots,
  );
  return {
    canOpen: canOpen === true,
    open: async (botId: BotId, onOpen?: () => void) => {
      if (!environmentId) return;
      const result = await open({ environmentId, input: { botId } });
      if (!AsyncResult.isSuccess(result)) return;
      onOpen?.();
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
      });
    },
  };
}
