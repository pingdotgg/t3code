import type { BotProfile, BotSession, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { TimelineSystemDivider } from "../chat/TimelineSystemDivider";
import { BotAvatar } from "./BotAvatar";
import { BotChatInlineDecisions } from "./BotChatInlineDecisions";
import { useBotSessionForThread, useOpenBotConversation } from "./useBotPlatform";

function BotSessionDividerBlock({
  environmentId,
  bot,
  session,
  previousSession,
  showFreshNote,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly session: BotSession;
  readonly previousSession: BotSession | null;
  readonly showFreshNote: boolean;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const { openThread } = useOpenBotConversation();
  const startedLabel = formatRelativeTimeLabel(session.startedAt, nowMs);
  const linkPrevious =
    previousSession !== null && previousSession.threadId !== session.threadId
      ? previousSession
      : null;

  return (
    <div className="flex w-full flex-col items-center gap-2 py-2" data-slot="bot-session-divider">
      <div className="w-full">
        <TimelineSystemDivider
          label={gt("New session")}
          detail={
            linkPrevious !== null
              ? gt("{time} · Previous session", { time: startedLabel })
              : startedLabel
          }
          icon={PlusIcon}
          {...(linkPrevious !== null
            ? {
                actionLabel: gt("Open previous session"),
                onAction: () => void openThread(environmentId, linkPrevious.threadId),
              }
            : {})}
        />
      </div>
      {showFreshNote ? (
        <p className="max-w-sm text-center text-xs text-muted-foreground">
          {gt(
            "{name} starts fresh from here. Memory and searchable history from earlier sessions stay available.",
            { name: bot.name },
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Shown at the top of a bot's message list when the session lives in a separate thread from an
 * earlier session (legacy multi-thread sessions).
 */
export function BotSessionTimelineHeader({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const match = useBotSessionForThread(environmentId, threadId);
  if (
    match === null ||
    match.session.kind !== "main" ||
    match.previousSession === null ||
    match.previousSession.threadId === match.session.threadId
  ) {
    return null;
  }
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane pt-1 sm:pt-2">
        <BotSessionDividerBlock
          environmentId={environmentId}
          bot={match.bot}
          session={match.session}
          previousSession={match.previousSession}
          showFreshNote={match.session.endedAt === null}
        />
      </div>
    </div>
  );
}

/**
 * Shown immediately at the bottom of a bot's continuous timeline right after clicking "New session",
 * before the first message of the new session is sent (at which point the message itself renders
 * the permanent in-timeline FreshSessionRow divider).
 */
export function BotSessionPendingFooter({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const match = useBotSessionForThread(environmentId, threadId);
  if (match === null) return null;
  const showFreshDivider =
    match.session.kind === "main" &&
    match.session.endedAt === null &&
    match.session.pendingFreshContext === true;
  const activeThreadId =
    match.mainSessions.find((candidate) => candidate.endedAt === null)?.threadId ?? threadId;

  return (
    <>
      <BotChatInlineDecisions
        environmentId={environmentId}
        threadId={threadId}
        targetThreadId={activeThreadId}
        bot={match.bot}
        isActiveSession={match.session.endedAt === null}
      />
      {showFreshDivider ? (
        <div className="messages-timeline-row-frame">
          <div className="chat-content-lane pt-2">
            <BotSessionDividerBlock
              environmentId={environmentId}
              bot={match.bot}
              session={match.session}
              previousSession={null}
              showFreshNote
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * Empty state for a bot session thread: shows the New session divider when rotating from an
 * earlier session, or a calm bot greeting on the first session. Non-bot threads render `fallback`.
 */
export function BotSessionEmptyState({
  environmentId,
  threadId,
  fallback,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const match = useBotSessionForThread(environmentId, threadId);
  if (match === null) return <>{fallback}</>;
  const { bot, session, previousSession } = match;
  const activeThreadId =
    match.mainSessions.find((candidate) => candidate.endedAt === null)?.threadId ?? threadId;

  if (previousSession !== null || session.pendingFreshContext === true) {
    return (
      <div className="w-full max-w-xl px-4">
        <BotSessionDividerBlock
          environmentId={environmentId}
          bot={bot}
          session={session}
          previousSession={previousSession}
          showFreshNote
        />
        <BotChatInlineDecisions
          environmentId={environmentId}
          threadId={threadId}
          targetThreadId={activeThreadId}
          bot={bot}
          isActiveSession={session.endedAt === null}
          framed={false}
        />
      </div>
    );
  }

  return (
    <div className="flex w-full max-w-xl flex-col items-center gap-3 px-4">
      <div className="flex max-w-sm flex-col items-center gap-2 text-center">
        <BotAvatar avatar={bot.avatar} size="md" primary={bot.isPrimary} />
        <p className="text-sm font-medium text-foreground">{bot.name}</p>
        <p className="text-xs text-muted-foreground">
          {bot.description.trim() || gt("Send a message to start chatting.")}
        </p>
      </div>
      <div className="w-full">
        <BotChatInlineDecisions
          environmentId={environmentId}
          threadId={threadId}
          targetThreadId={activeThreadId}
          bot={bot}
          isActiveSession={session.endedAt === null}
          framed={false}
        />
      </div>
    </div>
  );
}
