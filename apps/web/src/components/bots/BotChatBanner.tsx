import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { LayoutDashboardIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { selectActiveRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotAvatar } from "./BotAvatar";
import {
  useBotSessionForThread,
  useMarkBotReadWhenUnread,
  useOpenBotConversation,
  useTrackBotUsage,
} from "./useBotPlatform";

/**
 * The bot a thread talks to, in the chat header. Each bot session is its own thread, so this is
 * also where a session boundary shows: an ended session says so and links to the current one.
 */
export function BotChatBanner({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const [busy, setBusy] = useState(false);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const match = useBotSessionForThread(environmentId, threadId);
  const cockpitOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "bot-cockpit",
  );
  const canStart = useAtomValue(
    botPlatformEnvironment.sessionsStartNewSession.permissionAtom(environmentId),
  );
  const { openConversation, startSession } = useOpenBotConversation();
  const trackUsage = useTrackBotUsage();
  useMarkBotReadWhenUnread(environmentId, match?.bot ?? null);
  if (match === null) return null;
  const { bot, session } = match;
  const ended = session.endedAt !== null;

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    await action();
    setBusy(false);
  };

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-slot="bot-chat-banner">
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt("Open {name} details", { name: bot.name })}
            onClick={() => useRightPanelStore.getState().open(threadRef, "bot")}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full py-0.5 ps-0.5 pe-2 text-xs font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={
          ended ? (
            <T>
              Earlier session, started{" "}
              <Var>{formatRelativeTimeLabel(session.startedAt, nowMs)}</Var>
            </T>
          ) : (
            <T>
              Session started <Var>{formatRelativeTimeLabel(session.startedAt, nowMs)}</Var>
            </T>
          )
        }
      >
        <BotAvatar avatar={bot.avatar} size="sm" primary={bot.isPrimary} />
        <span className="max-w-32 truncate">{bot.name}</span>
      </SharedTooltipTrigger>
      <Button
        size="xs"
        variant={cockpitOpen ? "secondary" : "ghost"}
        aria-pressed={cockpitOpen}
        onClick={() => {
          useRightPanelStore.getState().toggle(threadRef, "bot-cockpit");
          trackUsage(environmentId, {
            category: "ui",
            eventType: "ui.cockpit_toggled",
            botId: bot.id,
            threadId,
            payload: { open: !cockpitOpen },
          });
        }}
      >
        <LayoutDashboardIcon />
        <T>Cockpit</T>
      </Button>
      {ended ? (
        <>
          <Badge variant="secondary" size="sm">
            <T>Earlier session</T>
          </Badge>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(() => openConversation(environmentId, bot.id))}
          >
            <T>Go to current session</T>
          </Button>
        </>
      ) : canStart ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void run(() =>
              startSession(environmentId, bot.id, {
                botName: bot.name,
                currentThreadId: threadId,
              }),
            )
          }
        >
          <PlusIcon />
          <T>New session</T>
        </Button>
      ) : null}
    </div>
  );
}
