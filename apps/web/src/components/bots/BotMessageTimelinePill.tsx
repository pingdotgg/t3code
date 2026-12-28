import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";

import { getClientSettings } from "~/hooks/useSettings";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { useRightPanelStore } from "~/rightPanelStore";
import { botsEnvironment } from "~/state/bots";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";

import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotAvatar } from "./botPresentation";

const SNIPPET_MAX_LENGTH = 160;

function messageSnippet(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SNIPPET_MAX_LENGTH ? `${line.slice(0, SNIPPET_MAX_LENGTH - 1)}…` : line;
}

/** A `t3_bot_message` call as one centered line; clicking opens the target bot's conversation. */
export function BotMessageTimelinePill({
  row,
  threadRef,
}: {
  readonly row: Extract<MessagesTimelineRow, { kind: "bot-message" }>;
  /** The thread the call was made in; null where its environment is unknown. */
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const environmentId = threadRef?.environmentId ?? null;
  const bots = useEnvironmentQueryData(
    row.botId !== null && environmentId !== null
      ? botsEnvironment.list({ environmentId, input: {} })
      : null,
  )?.bots;
  const targetBot = row.botId !== null ? bots?.find((bot) => bot.id === row.botId) : undefined;
  const botName = row.botName ?? targetBot?.name ?? gt`a bot`;
  const targetRef =
    environmentId !== null && row.threadId !== null
      ? scopeThreadRef(environmentId, row.threadId)
      : null;
  const targetShell = useQuietThreadShell(targetRef);
  const working =
    row.status === "running" || (targetShell !== null && isThreadWorking(targetShell));
  const avatarSeed = row.botId ?? botName;
  const targetEnabled = targetBot?.enabled ?? true;

  if (row.status === "failed") {
    return (
      <div className="flex justify-center py-1">
        <SharedTooltipTrigger
          render={
            <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-destructive/80" />
          }
          label={row.error ?? gt`The message was not delivered`}
        >
          <T>
            Could not message{" "}
            <BotAvatar
              seed={avatarSeed}
              bot={targetBot}
              environmentId={environmentId}
              state={targetEnabled ? "idle" : "off"}
              animated={false}
              size="xs"
            />
            <span className="truncate font-medium">
              <Var>{botName}</Var>
            </span>
          </T>
        </SharedTooltipTrigger>
      </div>
    );
  }

  const open = (intent: SideThreadOpenIntent) => {
    if (threadRef === null || targetRef === null) return;
    const target = resolveSideThreadOpenTarget({
      preference: getClientSettings().sideThreadOpenTarget,
      intent,
      panelAvailable: true,
    });
    if (target === "main") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetRef),
      });
      return;
    }
    useRightPanelStore.getState().openThread(threadRef, targetRef.threadId);
  };
  const triggerProps = threadRef !== null && targetRef !== null ? trigger(open) : {};
  const clickable = "onClick" in triggerProps;
  const content = (
    <T>
      Messaged{" "}
      <BotAvatar
        seed={avatarSeed}
        bot={targetBot}
        environmentId={environmentId}
        state={!targetEnabled ? "off" : working ? "working" : "idle"}
        animated={working}
        size="xs"
      />
      <span className="truncate font-medium text-foreground/90">
        <Var>{botName}</Var>
      </span>
    </T>
  );
  const dot = working ? (
    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
  ) : null;
  const label = row.text === null ? gt`Open bot conversation` : messageSnippet(row.text);

  return (
    <div className="flex justify-center py-1">
      <SharedTooltipTrigger
        render={
          clickable ? (
            <button
              type="button"
              aria-label={
                working
                  ? gt`Open conversation with ${{ botName }}, working`
                  : gt`Open conversation with ${{ botName }}`
              }
              {...triggerProps}
              className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground outline-hidden transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          ) : (
            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground" />
          )
        }
        label={label}
      >
        {content}
        {dot}
      </SharedTooltipTrigger>
    </div>
  );
}
