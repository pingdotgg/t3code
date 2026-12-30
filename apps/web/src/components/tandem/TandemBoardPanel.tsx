import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  hasTandemBoard,
  isTandemBubbleWorking,
  tandemApprovalTitle,
  tandemBubbleLine,
  tandemBubblePopLabel,
  tandemBubbleThreadLabel,
  tandemBubbleThreadToKeep,
  tandemPendingApproval,
  tandemPathLabel,
} from "@t3tools/client-runtime/tandem-board";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemBubble } from "@t3tools/contracts/tandemSession";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { useState } from "react";

import { tandemBoard } from "../../state/desktopControl";
import { useEnvironmentConnected, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerConfigAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

/** What Tandem's live session is working on, on this Mac; nothing while the session is off. */
export function TandemBoardButton() {
  const environmentId = usePrimaryEnvironmentId();
  const offered = useAtomValue(primaryServerConfigAtom, hasTandemBoard);
  if (environmentId === null || !offered) return null;
  return <Board key={environmentId} environmentId={environmentId} />;
}

function Board({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const connected = useEnvironmentConnected(environmentId);
  const canWrite = useAtomValue(tandemBoard.pop.permissionAtom(environmentId));
  const { data, error } = useEnvironmentQuery(
    connected ? tandemBoard.board({ environmentId, input: {} }) : null,
  );
  const pop = useAtomCommand(tandemBoard.pop);
  const promote = useAtomCommand(tandemBoard.promote);
  const stop = useAtomCommand(tandemBoard.stop);
  const [open, setOpen] = useState(false);
  const bubbles = data?.bubbles ?? [];
  const working = bubbles.filter(isTandemBubbleWorking).length;
  const label = gt`Tandem live session`;
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={<PopoverTrigger render={<SidebarMenuButton size="icon" aria-label={label} />} />}
          label={label}
        >
          <AudioLinesIcon />
          {working > 0 ? (
            <span className="absolute right-0 top-0 flex">
              <Badge size="sm">{working}</Badge>
            </span>
          ) : null}
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="start" padding="compact" width="lg">
          <div className="flex min-h-7 items-center gap-2">
            <PopoverTitle>{label}</PopoverTitle>
            {working > 0 ? (
              <span className="ms-auto flex">
                <Button
                  variant="ghost-destructive"
                  size="compact"
                  disabled={!canWrite}
                  onClick={() => void stop({ environmentId, input: {} })}
                >
                  <T>Stop all</T>
                </Button>
              </span>
            ) : null}
          </div>
          {data === null ? null : (
            <p className="text-xs text-muted-foreground">{m(tandemPathLabel(data.path))}</p>
          )}
          {error !== null ? (
            <p className="mt-2 text-xs text-destructive-foreground">{error}</p>
          ) : bubbles.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">
              <T>Nothing running. Talk to the pill to start something.</T>
            </p>
          ) : (
            <ul className="mt-1 max-h-96 divide-y divide-border/60 overflow-y-auto">
              {bubbles.map((bubble) => (
                <BubbleRow
                  key={bubble.id}
                  bubble={bubble}
                  environmentId={environmentId}
                  canWrite={canWrite}
                  onPop={() => void pop({ environmentId, input: { bubbleId: bubble.id } })}
                  onKeep={(threadId) => void promote({ environmentId, input: { threadId } })}
                  onOpenThread={() => {
                    setOpen(false);
                    if (isMobile) setOpenMobile(false);
                  }}
                />
              ))}
            </ul>
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

function BubbleRow({
  bubble,
  environmentId,
  canWrite,
  onPop,
  onKeep,
  onOpenThread,
}: {
  readonly bubble: TandemBubble;
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  readonly onPop: () => void;
  readonly onKeep: (threadId: ThreadId) => void;
  readonly onOpenThread: () => void;
}) {
  const m = useMessages();
  const threadToKeep = tandemBubbleThreadToKeep(bubble);
  const approval = tandemPendingApproval(bubble);
  return (
    <li className="flex items-start gap-2 py-2">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span dir="auto" className="text-sm break-words">
          {bubble.goal}
        </span>
        <span dir="auto" className="line-clamp-2 text-xs break-words text-muted-foreground">
          {tandemBubbleLine(bubble)}
        </span>
        {approval === null ? null : (
          <div className="my-1 flex flex-col gap-0.5 rounded-md border border-primary/40 px-2 py-1.5 text-xs">
            <span dir="auto" className="font-medium break-words">
              {m(tandemApprovalTitle(approval))}
            </span>
            <span dir="auto" className="break-words whitespace-pre-wrap">
              {approval.what}
            </span>
            <span className="text-muted-foreground">
              <T>Say yes to Tandem to go ahead</T>
            </span>
          </div>
        )}
        {bubble.threadId === null ? null : (
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(scopeThreadRef(environmentId, bubble.threadId))}
            className="self-start text-xs text-primary hover:underline"
            onClick={onOpenThread}
          >
            {m(tandemBubbleThreadLabel(bubble))}
          </Link>
        )}
      </div>
      {threadToKeep === null ? null : (
        <Button
          variant="ghost"
          size="compact"
          disabled={!canWrite}
          onClick={() => onKeep(threadToKeep)}
        >
          <T>Keep as a thread</T>
        </Button>
      )}
      <Button variant="ghost" size="compact" disabled={!canWrite} onClick={onPop}>
        {m(tandemBubblePopLabel(bubble))}
      </Button>
    </li>
  );
}
