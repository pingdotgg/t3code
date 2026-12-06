import type { EnvironmentBot } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveSpeakingBot } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { useStableCallback } from "../../lib/useStableCallback";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import {
  createNewTaskDraft,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useThreadListActions } from "./useThreadListActions";

/**
 * The project a bot's new chat runs in. A filed bot's is its folder's, or null once that project
 * is gone. An unfiled bot's is its last chat's, the remembered one, else the first.
 */
function resolveBotChatProject(entry: EnvironmentBot, chat: EnvironmentThreadShell | null) {
  const projects = appAtomRegistry
    .get(environmentProjects.projectsAtom)
    .filter(
      (project) => project.environmentId === entry.environmentId && project.archivedAt == null,
    );
  if (entry.projectId !== null) {
    return projects.find((project) => project.id === entry.projectId) ?? null;
  }
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const last = AsyncResult.isSuccess(preferences) ? preferences.value.lastThreadProject : undefined;
  return (
    projects.find((project) => project.id === chat?.projectId) ??
    projects.find(
      (project) => project.environmentId === last?.environmentId && project.id === last.projectId,
    ) ??
    projects[0] ??
    null
  );
}

/** Opens a bot's ongoing chat or starts its next one, as the web sidebar's bot list does. */
export function useBotChatActions(options: {
  readonly onOpenChat: (chat: EnvironmentThreadShell) => void;
  readonly onStartChat: (params: ReactNavigation.RootParamList["Thread"]) => void;
}) {
  const { archiveThread } = useThreadListActions();

  const startBotChat = async (entry: EnvironmentBot, previous: EnvironmentThreadShell | null) => {
    const project = resolveBotChatProject(entry, previous);
    if (project === null) {
      Dialog.alert(
        entry.projectId === null
          ? m(msg`Add a project on this environment to chat with ${{ bot: entry.bot.name }}`)
          : m(msg`The assignment ${{ bot: entry.bot.name }} is in was archived or removed`),
      );
      return;
    }
    await waitForComposerDraftsLoaded();
    const draftKey = createNewTaskDraft({
      environmentId: project.environmentId,
      projectId: project.id,
    });
    const bots = appAtomRegistry
      .get(threadListEnvironmentsAtom)
      .bots.filter((candidate) => candidate.environmentId === entry.environmentId)
      .map((candidate) => candidate.bot);
    const modelSelection = resolveSpeakingBot(bots, entry.bot.id)?.speaker.modelSelection;
    updateComposerDraftSettings(draftKey, {
      botId: entry.bot.id,
      ...(modelSelection === undefined ? {} : { modelSelection }),
    });
    options.onStartChat({ draft: { draftId: draftKey, title: entry.bot.name } });
  };

  return {
    openBotChat: useStableCallback((entry: EnvironmentBot, chat: EnvironmentThreadShell | null) => {
      if (chat === null) void startBotChat(entry, null);
      else options.onOpenChat(chat);
    }),
    // A bot has one ongoing chat, so a new one archives the last.
    newBotChat: useStableCallback(
      async (entry: EnvironmentBot, chat: EnvironmentThreadShell | null) => {
        if (chat !== null && !(await archiveThread(chat))) return;
        await startBotChat(entry, chat);
      },
    ),
  };
}
