import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { botPlatformSupport } from "@t3tools/client-runtime/state/bot-platform";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotId,
  BotProfile,
  BotUsageRecordItem as UsageRecordItem,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useContext, useEffect } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { buildThreadRouteParams } from "~/threadRoutes";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { toastManager } from "../ui/toast";

// One page of sessions maps threads to bots; older sessions past it show as plain threads.
const BOT_SESSION_LOOKUP_LIMIT = 200;

const inFlightMarkReadKeys = new Set<string>();

type ClientUsageEvent = Omit<UsageRecordItem, "surface" | "occurredAt">;

const detectBotUsageSurface = (): "web" | "desktop" =>
  typeof window !== "undefined" && window.desktopBridge !== undefined ? "desktop" : "web";

/** Fire-and-forget usage telemetry: server stamps occurredAt and failures are swallowed. */
export function useTrackBotUsage() {
  const recordUsage = useAtomCommand(botPlatformEnvironment.usageRecord, {
    reportFailure: false,
    reportDefect: false,
  });
  return useStableCallback((environmentId: EnvironmentId, event: ClientUsageEvent) => {
    void recordUsage({
      environmentId,
      input: { events: [{ surface: detectBotUsageSurface(), ...event }] },
    }).catch(() => {});
  });
}

async function markBotReadOnce(
  environmentId: EnvironmentId,
  botId: BotId,
  run: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly botId: BotId };
  }) => Promise<unknown>,
) {
  const key = `${environmentId}:${botId}`;
  if (inFlightMarkReadKeys.has(key)) return;
  inFlightMarkReadKeys.add(key);
  await run({ environmentId, input: { botId } });
  inFlightMarkReadKeys.delete(key);
}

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
export function useBotSessions(environmentId: EnvironmentId | null) {
  const supported = useBotPlatformSupport(environmentId) === true;
  return useEnvironmentQuery(
    environmentId !== null && supported
      ? botPlatformEnvironment.sessionsList({
          environmentId,
          input: { includeEnded: true, limit: BOT_SESSION_LOOKUP_LIMIT },
        })
      : null,
  );
}

/** The bot and session behind a thread, or null for an ordinary thread or a server without bots. */
export function useBotSessionForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const sessions = useBotSessions(environmentId);
  const bots = useBotList(environmentId);
  if (environmentId === null || threadId === null) return null;
  const allSessions = sessions.data?.sessions ?? [];
  const matching = allSessions
    .filter((candidate) => candidate.threadId === threadId)
    .toSorted(
      (left, right) =>
        Number(left.endedAt !== null) - Number(right.endedAt !== null) ||
        right.startedAt.localeCompare(left.startedAt),
    );
  const session = matching[0];
  if (session === undefined) return null;
  const bot = bots.data?.bots.find((candidate) => candidate.id === session.botId);
  if (bot === undefined || bot.deletedAt !== null) return null;
  const mainSessions = allSessions
    .filter((candidate) => candidate.botId === bot.id && candidate.kind === "main")
    .toSorted((left, right) => left.startedAt.localeCompare(right.startedAt));
  const index = mainSessions.findIndex((candidate) => candidate.id === session.id);
  const previousSession = index > 0 ? (mainSessions[index - 1] ?? null) : null;
  return { bot, session, mainSessions, previousSession };
}

/** Clears a bot's unread indicator once the user views its chat or Living Cockpit. */
export function useMarkBotReadWhenUnread(
  environmentId: EnvironmentId,
  bot: Pick<BotProfile, "id" | "unread"> | null,
) {
  const canMarkRead = useAtomValue(
    botPlatformEnvironment.botsMarkRead.permissionAtom(environmentId),
  );
  const markRead = useAtomCommand(botPlatformEnvironment.botsMarkRead, {
    reportFailure: false,
  });
  const botId = bot?.id ?? null;
  const unread = bot?.unread === true;
  const markReadStable = useStableCallback((id: BotId) => {
    void markBotReadOnce(environmentId, id, markRead);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears server-side unread state when viewing an unread bot's chat or cockpit
  useEffect(() => {
    if (botId === null || !unread || !canMarkRead) return;
    markReadStable(botId);
  }, [botId, unread, canMarkRead, markReadStable]);
}

/** Opens a bot's current main session, starting one when it has none yet. */
export function useOpenBotConversation() {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const getMainConversation = useAtomQueryRunner(
    botPlatformEnvironment.sessionsGetMainConversation,
    { refresh: true },
  );
  const startNewSession = useAtomCommand(botPlatformEnvironment.sessionsStartNewSession, {
    reportFailure: false,
  });
  const markRead = useAtomCommand(botPlatformEnvironment.botsMarkRead, {
    reportFailure: false,
  });
  const trackUsage = useTrackBotUsage();

  const clearUnreadIfNeeded = (environmentId: EnvironmentId, botId: BotId) => {
    if (!registry.get(botPlatformEnvironment.botsMarkRead.permissionAtom(environmentId))) return;
    const listed = AsyncResult.getOrElse(
      registry.get(botPlatformEnvironment.botsList({ environmentId, input: {} })),
      () => null,
    );
    const bot = listed?.bots.find((candidate) => candidate.id === botId);
    if (bot?.unread === true) {
      void markBotReadOnce(environmentId, botId, markRead);
    }
  };

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });

  const startSession = async (
    environmentId: EnvironmentId,
    botId: BotId,
    options?: {
      readonly botName?: string;
      readonly silent?: boolean;
      readonly currentThreadId?: ThreadId;
    },
  ) => {
    const started = await startNewSession({ environmentId, input: { botId } });
    if (started._tag !== "Success") {
      if (!isAtomCommandInterrupted(started)) {
        const detail = errorDisplayMessage(squashAtomCommandFailure(started), m);
        toastManager.add({
          type: "error",
          title: gt("Couldn't start a new session"),
          description: detail ?? gt("Try again or check this bot's engine in Bot details."),
        });
      }
      return false;
    }
    clearUnreadIfNeeded(environmentId, botId);
    if (started.value.session.threadId !== options?.currentThreadId) {
      await openThread(environmentId, started.value.session.threadId);
    }
    if (options?.silent !== true) {
      toastManager.add({
        type: "success",
        title: gt("New session started"),
        description: options?.botName
          ? gt("{name} starts fresh here. Memory and past session history stay available.", {
              name: options.botName,
            })
          : gt("Starting fresh here. Memory and past session history stay available."),
      });
    }
    return true;
  };

  const openConversation = async (environmentId: EnvironmentId, botId: BotId) => {
    const conversation = await getMainConversation({ environmentId, input: { botId } });
    if (conversation._tag !== "Success") return false;
    const active = conversation.value.sessions.find(
      (session) => session.id === conversation.value.activeSessionId,
    );
    if (active === undefined) return startSession(environmentId, botId, { silent: true });
    clearUnreadIfNeeded(environmentId, botId);
    trackUsage(environmentId, {
      category: "bot",
      eventType: "bot.opened",
      botId,
      threadId: active.threadId,
    });
    await openThread(environmentId, active.threadId);
    return true;
  };

  return { openConversation, startSession, openThread };
}
