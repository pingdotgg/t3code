import { RegistryContext } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/** Every session the environment knows, so a thread can be traced to its bot. */
const SESSION_INDEX_INPUT = { includeEnded: true, limit: 200 } as const;

export function useBotRoster(environmentId: EnvironmentId | null) {
  const bots = useEnvironmentQuery(
    environmentId === null ? null : botPlatformEnvironment.botsList({ environmentId, input: {} }),
  );
  const sections = useEnvironmentQuery(
    environmentId === null
      ? null
      : botPlatformEnvironment.sectionsList({ environmentId, input: {} }),
  );
  return {
    bots: bots.data?.bots ?? [],
    sections: sections.data?.sections ?? [],
    // Servers without the bot platform answer with a failure; callers say it isn't available.
    unavailable: bots.failure !== null,
    loading: bots.data === null && bots.failure === null,
    refresh: bots.refresh,
  };
}

export function useBotSessionIndex(environmentId: EnvironmentId | null) {
  const sessions = useEnvironmentQuery(
    environmentId === null
      ? null
      : botPlatformEnvironment.sessionsList({ environmentId, input: SESSION_INDEX_INPUT }),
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
  const session = sessions.find((candidate) => candidate.threadId === threadId) ?? null;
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
    options: { readonly replace: boolean },
  ): Promise<string | null> => {
    const started = await startNewSession({ environmentId, input: { botId: bot.id } });
    if (started._tag !== "Success") return botCommandError(started, m);
    openThread(environmentId, started.value.session, options.replace);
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
