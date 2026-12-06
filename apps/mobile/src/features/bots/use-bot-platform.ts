import { RegistryContext } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { botPlatformSupport } from "@t3tools/client-runtime/state/bot-platform";
import {
  type AtomCommandResult,
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { BotProfile, BotSession, EnvironmentId } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { useContext } from "react";

import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/** Every session the environment knows, so a thread can be traced to its bot. */
const SESSION_INDEX_INPUT = { includeEnded: true, limit: 200 } as const;

/** Whether the server runs bots: null until its config loads, false on older servers. */
function useBotPlatformSupport(environmentId: EnvironmentId | null) {
  return botPlatformSupport(useEnvironmentServerConfig(environmentId));
}

export function useBotRoster(environmentId: EnvironmentId | null) {
  const support = useBotPlatformSupport(environmentId);
  const botEnvironmentId = support === true ? environmentId : null;
  const bots = useEnvironmentQuery(
    botEnvironmentId === null
      ? null
      : botPlatformEnvironment.botsList({ environmentId: botEnvironmentId, input: {} }),
  );
  const sections = useEnvironmentQuery(
    botEnvironmentId === null
      ? null
      : botPlatformEnvironment.sectionsList({ environmentId: botEnvironmentId, input: {} }),
  );
  const unavailable = support === false || bots.failure !== null;
  return {
    bots: bots.data?.bots ?? [],
    sections: sections.data?.sections ?? [],
    // Servers without the bot platform say so in their capabilities or fail the query.
    unavailable,
    loading: !unavailable && bots.data === null,
    refresh: bots.refresh,
  };
}

export function useBotSessionIndex(environmentId: EnvironmentId | null) {
  const botEnvironmentId = useBotPlatformSupport(environmentId) === true ? environmentId : null;
  const sessions = useEnvironmentQuery(
    botEnvironmentId === null
      ? null
      : botPlatformEnvironment.sessionsList({
          environmentId: botEnvironmentId,
          input: SESSION_INDEX_INPUT,
        }),
  );
  return sessions.data?.sessions ?? [];
}

export interface BotThreadContext {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly session: BotSession;
  /** The bot's main sessions, oldest first. */
  readonly mainSessions: ReadonlyArray<BotSession>;
}

/** The bot a thread belongs to, or null for ordinary threads and servers without bots. */
export function useBotThread(
  environmentId: EnvironmentId | null,
  threadId: string | null,
): BotThreadContext | null {
  const sessions = useBotSessionIndex(threadId === null ? null : environmentId);
  const matching = sessions
    .filter((candidate) => candidate.threadId === threadId)
    .sort(
      (left, right) =>
        Number(left.endedAt !== null) - Number(right.endedAt !== null) ||
        right.startedAt.localeCompare(left.startedAt),
    );
  const session = matching[0] ?? null;
  const { bots } = useBotRoster(session === null ? null : environmentId);
  const bot =
    session === null ? null : (bots.find((candidate) => candidate.id === session.botId) ?? null);
  if (environmentId === null || session === null || bot === null) return null;
  const mainSessions = sessions
    .filter((candidate) => candidate.botId === bot.id && candidate.kind === "main")
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  return { environmentId, bot, session, mainSessions };
}

export function botCommandError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: ReturnType<typeof useMessages>,
): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  return (
    errorDisplayMessage(squashAtomCommandFailure(result), resolve) ??
    resolve(msg("That didn't work. Try again."))
  );
}

/**
 * Opens a bot's main conversation: its active session's thread, or a fresh session when it has
 * none yet. `replace` swaps the current thread for the new one, as after "New session".
 */
export function useOpenBotConversation() {
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const m = useMessages();
  const startNewSession = useAtomCommand(botPlatformEnvironment.sessionsStartNewSession, {
    label: "start bot session",
    reportFailure: false,
  });
  const openThread = (environmentId: EnvironmentId, session: BotSession, replace: boolean) => {
    const params = { environmentId, threadId: session.threadId };
    navigation.dispatch(
      replace ? StackActions.replace("Thread", params) : StackActions.push("Thread", params),
    );
  };
  const startSession = async (
    environmentId: EnvironmentId,
    bot: BotProfile,
    options: { readonly replace: boolean; readonly currentThreadId?: string },
  ): Promise<string | null> => {
    const started = await startNewSession({ environmentId, input: { botId: bot.id } });
    if (started._tag !== "Success") return botCommandError(started, m);
    if (started.value.session.threadId !== options.currentThreadId) {
      openThread(environmentId, started.value.session, options.replace);
    }
    return null;
  };
  const open = async (environmentId: EnvironmentId, bot: BotProfile): Promise<string | null> => {
    const main = await executeAtomQuery(
      registry,
      botPlatformEnvironment.sessionsGetMainConversation({
        environmentId,
        input: { botId: bot.id },
      }),
      { refresh: true, reportFailure: false },
    );
    if (main._tag !== "Success") return botCommandError(main, m);
    const active = main.value.sessions.find((session) => session.id === main.value.activeSessionId);
    if (active !== undefined) {
      openThread(environmentId, active, false);
      return null;
    }
    return startSession(environmentId, bot, { replace: false });
  };
  return { open, startSession };
}
