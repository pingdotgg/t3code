import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { botPlatformSupport } from "@t3tools/client-runtime/state/bot-platform";
import {
  type AtomCommandResult,
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_BOT_PROTECTED_DOMAINS,
  type BotAutonomyPolicy,
  type BotAutonomyPolicySetInput,
  type BotCockpitAppSnapshot,
  type BotDecision,
  type BotDecisionId,
  type BotDecisionResolution,
  type BotId,
  type BotProfile,
  type BotSession,
  type BotTrackedWorker,
  type BotTrigger,
  type BotTriggerId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/** Every session the environment knows, so a thread can be traced to its bot. */
const SESSION_INDEX_INPUT = { includeEnded: true, limit: 200 } as const;

/** Enough recent decisions to cover a bot's queue without paging on a phone. */
const DECISION_LIST_LIMIT = 50;

const COMMAND_OPTIONS = { reportFailure: false } as const;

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

export interface BotDecisionQueue {
  readonly decisions: ReadonlyArray<BotDecision>;
  /** Domains that always ask first, so "auto-allow" stays off for their action classes. */
  readonly protectedDomains: ReadonlyArray<string>;
  readonly busyDecisionId: BotDecisionId | null;
  readonly error: string | null;
  readonly resolveDecision: (
    decision: BotDecision,
    resolution: BotDecisionResolution,
    note?: string,
  ) => void;
}

/**
 * The decisions a bot waits on, with the policy that decides whether "auto-allow" may be offered.
 * The chat chrome and the cockpit share it, so an answer lands in both.
 */
export function useBotDecisionQueue(
  environmentId: EnvironmentId,
  botId: BotId | null,
): BotDecisionQueue {
  const m = useMessages();
  const list = useEnvironmentQuery(
    botId === null
      ? null
      : botPlatformEnvironment.decisionsList({
          environmentId,
          input: { botId, limit: DECISION_LIST_LIMIT },
        }),
  );
  const policy = useEnvironmentQuery(
    botId === null
      ? null
      : botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId } }),
  );
  const resolve = useAtomCommand(botPlatformEnvironment.decisionsResolve, COMMAND_OPTIONS);
  const [busyDecisionId, setBusyDecisionId] = useState<BotDecisionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resolveDecision = (
    decision: BotDecision,
    resolution: BotDecisionResolution,
    note?: string,
  ) => {
    if (busyDecisionId !== null) return;
    setBusyDecisionId(decision.id);
    setError(null);
    void resolve({
      environmentId,
      input: {
        decisionId: decision.id,
        resolution,
        ...(note === undefined || note.length === 0 ? {} : { note }),
      },
    }).then((result) => {
      setBusyDecisionId(null);
      setError(botCommandError(result, m));
    });
  };
  return {
    decisions: list.data?.decisions ?? [],
    protectedDomains: policy.data?.policy.protectedDomains ?? DEFAULT_BOT_PROTECTED_DOMAINS,
    busyDecisionId,
    error,
    resolveDecision,
  };
}

export interface BotAutonomyView {
  readonly policy: BotAutonomyPolicy | null;
  readonly triggers: ReadonlyArray<BotTrigger>;
  readonly workers: ReadonlyArray<BotTrackedWorker>;
  readonly busyTriggerId: BotTriggerId | null;
  readonly error: string | null;
  readonly canRunTrigger: boolean;
  readonly setPolicy: (patch: Omit<BotAutonomyPolicySetInput, "botId">) => void;
  readonly runTriggerNow: (triggerId: BotTriggerId) => void;
}

/** A bot's operating posture and the loops it runs, with the writes that change them. */
export function useBotAutonomy(environmentId: EnvironmentId, botId: BotId | null): BotAutonomyView {
  const m = useMessages();
  const policy = useEnvironmentQuery(
    botId === null
      ? null
      : botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId } }),
  );
  const triggers = useEnvironmentQuery(
    botId === null
      ? null
      : botPlatformEnvironment.triggersList({ environmentId, input: { botId } }),
  );
  const workers = useEnvironmentQuery(
    botId === null ? null : botPlatformEnvironment.workersList({ environmentId, input: { botId } }),
  );
  const setPolicyCommand = useAtomCommand(
    botPlatformEnvironment.autonomySetPolicy,
    COMMAND_OPTIONS,
  );
  const runNowCommand = useAtomCommand(botPlatformEnvironment.triggersRunNow, COMMAND_OPTIONS);
  const canRunTrigger = useAtomValue(
    botPlatformEnvironment.triggersRunNow.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [busyTriggerId, setBusyTriggerId] = useState<BotTriggerId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setPolicy = (patch: Omit<BotAutonomyPolicySetInput, "botId">) => {
    if (botId === null || busy) return;
    setBusy(true);
    setError(null);
    void setPolicyCommand({ environmentId, input: { botId, ...patch } }).then((result) => {
      setBusy(false);
      setError(botCommandError(result, m));
    });
  };
  const runTriggerNow = (triggerId: BotTriggerId) => {
    if (botId === null || busyTriggerId !== null) return;
    setBusyTriggerId(triggerId);
    setError(null);
    void runNowCommand({ environmentId, input: { botId, triggerId } }).then((result) => {
      setBusyTriggerId(null);
      setError(botCommandError(result, m));
    });
  };
  return {
    policy: policy.data?.policy ?? null,
    triggers: triggers.data?.triggers ?? [],
    workers: workers.data?.workers ?? [],
    busyTriggerId,
    error,
    canRunTrigger,
    setPolicy,
    runTriggerNow,
  };
}

export interface BotCockpitSnapshotView {
  readonly snapshot: BotCockpitAppSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

/** A bot's workspace app and live state, read only while its cockpit is on screen. */
export function useBotCockpitSnapshot(
  environmentId: EnvironmentId,
  botId: BotId | null,
  enabled: boolean,
): BotCockpitSnapshotView {
  const query = useEnvironmentQuery(
    botId === null || !enabled
      ? null
      : botPlatformEnvironment.cockpitRead({ environmentId, input: { botId } }),
  );
  const recordUsage = useAtomCommand(botPlatformEnvironment.usageRecord, {
    label: "record bot usage",
    reportFailure: false,
    reportDefect: false,
  });
  const recordCockpitOpened = useEffectEvent(() => {
    if (botId === null) return;
    void recordUsage({
      environmentId,
      input: {
        events: [{ surface: "mobile", category: "cockpit", eventType: "cockpit.opened", botId }],
      },
    });
  });
  const openedKey = enabled && botId !== null ? `${environmentId}:${botId}` : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- logs one mobile cockpit open event per bot view activation
  useEffect(() => {
    if (openedKey !== null) recordCockpitOpened();
  }, [openedKey]);

  const refresh = () => {
    if (botId !== null) {
      void recordUsage({
        environmentId,
        input: {
          events: [
            { surface: "mobile", category: "cockpit", eventType: "cockpit.refreshed", botId },
          ],
        },
      });
    }
    query.refresh();
  };
  return {
    snapshot: query.data,
    loading: query.isPending,
    error: query.error,
    refresh,
  };
}

/**
 * Clears a bot's unread dot once its conversation is on screen. The server pushes `botsChanged`,
 * so one write settles both the roster and this hook.
 */
export function useMarkBotRead(context: BotThreadContext | null): void {
  const markRead = useAtomCommand(botPlatformEnvironment.botsMarkRead, {
    label: "mark bot read",
    reportFailure: false,
  });
  const environmentId = context?.environmentId ?? null;
  const botId = context?.bot.id ?? null;
  const unread = context?.bot.unread === true;
  const canMarkRead = useAtomValue(
    botPlatformEnvironment.botsMarkRead.permissionAtom(environmentId),
  );
  const markReadOnce = useEffectEvent(() => {
    if (environmentId === null || botId === null) return;
    void markRead({ environmentId, input: { botId } });
  });
  // One key per unread conversation on screen, so switching bots marks the new one too.
  const readKey = unread && canMarkRead && botId !== null ? `${environmentId}:${botId}` : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a bot conversation tells the server it was read, which clears the roster's unread dot
  useEffect(() => {
    if (readKey !== null) markReadOnce();
  }, [readKey]);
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
  const recordUsage = useAtomCommand(botPlatformEnvironment.usageRecord, {
    label: "record bot usage",
    reportFailure: false,
    reportDefect: false,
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
    void recordUsage({
      environmentId,
      input: {
        events: [{ surface: "mobile", category: "bot", eventType: "bot.opened", botId: bot.id }],
      },
    });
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
