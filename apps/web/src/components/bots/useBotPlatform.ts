import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botPlatformSupport } from "@t3tools/client-runtime/state/bot-platform";
import type { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";

import { buildThreadRouteParams } from "~/threadRoutes";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

// One page of sessions maps threads to bots; older sessions past it show as plain threads.
const BOT_SESSION_LOOKUP_LIMIT = 200;

/** Whether the server runs bots: null until its config loads, false on older servers. */
function useBotPlatformSupport(environmentId: EnvironmentId | null) {
  return botPlatformSupport(useAtomValue(serverEnvironment.configValueAtom(environmentId)));
}

export function useBotList(environmentId: EnvironmentId | null) {
  const support = useBotPlatformSupport(environmentId);
  const query = useEnvironmentQuery(
    environmentId === null || support !== true
      ? null
      : botPlatformEnvironment.botsList({ environmentId, input: {} }),
  );
  return {
    ...query,
    supported: support === true,
    unavailable: support === false || query.error !== null,
  };
}

/** Every recent session in the environment, the lookup that tells bot threads apart. */
export function useBotSessions(environmentId: EnvironmentId) {
  const supported = useBotPlatformSupport(environmentId) === true;
  return useEnvironmentQuery(
    supported
      ? botPlatformEnvironment.sessionsList({
          environmentId,
          input: { includeEnded: true, limit: BOT_SESSION_LOOKUP_LIMIT },
        })
      : null,
  );
}

/** The bot and session behind a thread, or null for an ordinary thread or a server without bots. */
export function useBotSessionForThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const sessions = useBotSessions(environmentId);
  const bots = useBotList(environmentId);
  const session = sessions.data?.sessions.find((candidate) => candidate.threadId === threadId);
  if (session === undefined) return null;
  const bot = bots.data?.bots.find((candidate) => candidate.id === session.botId);
  if (bot === undefined || bot.deletedAt !== null) return null;
  return { bot, session };
}

/** Opens a bot's current main session, starting one when it has none yet. */
export function useOpenBotConversation() {
  const router = useRouter();
  const getMainConversation = useAtomQueryRunner(
    botPlatformEnvironment.sessionsGetMainConversation,
    { refresh: true },
  );
  const startNewSession = useAtomCommand(botPlatformEnvironment.sessionsStartNewSession);

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });

  const startSession = async (environmentId: EnvironmentId, botId: BotId) => {
    const started = await startNewSession({ environmentId, input: { botId } });
    if (started._tag !== "Success") return false;
    await openThread(environmentId, started.value.session.threadId);
    return true;
  };

  const openConversation = async (environmentId: EnvironmentId, botId: BotId) => {
    const conversation = await getMainConversation({ environmentId, input: { botId } });
    if (conversation._tag !== "Success") return false;
    const active = conversation.value.sessions.find(
      (session) => session.id === conversation.value.activeSessionId,
    );
    if (active === undefined) return startSession(environmentId, botId);
    await openThread(environmentId, active.threadId);
    return true;
  };

  return { openConversation, startSession, openThread };
}
