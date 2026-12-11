import { useAtomValue } from "@effect/atom-react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  PLUGIN_BOARD_LANES,
  type EnvironmentMachineKind,
  type PluginBoardLane,
  type PluginBoardState,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { use, type ComponentProps } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { runsAtoms } from "~/rpc/runs";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { useAgentModelCatalog } from "../agentModels.logic";
import {
  boardCardAgentsLine,
  boardCardSpend,
  boardCardStatus,
  boardCardWaitsOnYou,
  type BoardCardStatus,
} from "./boardCard.logic";
import type { BoardLaneCard } from "./boardList.logic";
import { BOARD_CARD_STATUS_LOOK, formatWholeUsd, useBoardLaneLabels } from "./boardLook";
import { ReopenInitiativeRequestContext } from "./useReopenInitiative";

export interface BoardLaneCardActions {
  readonly move: boolean;
  readonly close: boolean;
  readonly remove: boolean;
}

export interface BoardCardDragData {
  readonly card: BoardLaneCard;
  readonly actions: BoardLaneCardActions;
}

export const boardLaneCardKey = (card: Pick<BoardLaneCard, "environmentId" | "slug">) =>
  `${card.environmentId}:${card.slug}`;

function StatusSlot({
  status,
  nowMs,
}: {
  readonly status: BoardCardStatus;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const age = (ms: number) => formatElapsedDurationLabel(new Date(ms).toISOString(), nowMs, m);
  switch (status.kind) {
    case "closed":
      return (
        <span className="text-xs tabular-nums text-secondary-label">
          {status.outcome === "dropped"
            ? gt("Dropped {age}", { age: age(status.atMs) })
            : gt("Closed {age}", { age: age(status.atMs) })}
        </span>
      );
    case "idle":
      return (
        <span className="text-xs font-medium tabular-nums text-muted-foreground">
          {gt("Idle {age}", { age: age(status.sinceMs) })}
        </span>
      );
    case "age":
      return status.sinceMs === null ? null : (
        <span className="text-xs tabular-nums text-secondary-label">{age(status.sinceMs)}</span>
      );
    default: {
      const { icon: Icon, className } = BOARD_CARD_STATUS_LOOK[status.kind];
      const label =
        status.kind === "working"
          ? status.sinceMs === null
            ? gt("Working", { $context: "initiative status" })
            : gt("Working {duration}", {
                duration: age(status.sinceMs),
                $context: "initiative status",
              })
          : {
              input: gt("Input", { $context: "initiative status: needs user input" }),
              decision: gt("Decision", { $context: "initiative status: decision waiting" }),
              ceiling: gt("Paused", { $context: "initiative status: spend ceiling reached" }),
              failed: gt("Failed", { $context: "initiative status" }),
              stuck: gt("Stuck", { $context: "initiative status" }),
              offline: gt("Offline", { $context: "initiative status: machine offline" }),
            }[status.kind];
      return (
        <span
          className={cn(
            "inline-flex items-center gap-1 text-xs font-medium tabular-nums",
            className,
          )}
        >
          <Icon aria-hidden className="size-3" />
          {label}
        </span>
      );
    }
  }
}

function SpendItem({ card }: { readonly card: BoardLaneCard }) {
  const gt = useGT();
  const spend = boardCardSpend(card);
  const amount = (usd: number, estimated: boolean) =>
    `${estimated ? "~" : ""}${formatWholeUsd(usd)}`;
  switch (spend.kind) {
    case "none":
      return null;
    case "total":
      return <>{amount(spend.usd, spend.estimated)}</>;
    case "of":
      return (
        <span
          className={cn("inline-flex items-center gap-1", spend.near && "text-warning-foreground")}
        >
          {spend.near ? <TriangleAlertIcon aria-hidden className="size-3" /> : null}
          {gt("{spent} of {ceiling}", {
            spent: amount(spend.usd, spend.estimated),
            ceiling: formatWholeUsd(spend.ceilingUsd),
          })}
        </span>
      );
    case "ceiling-reached":
      return (
        <span className="inline-flex items-center gap-1 text-warning-foreground">
          <TriangleAlertIcon aria-hidden className="size-3" />
          {gt("{ceiling} ceiling reached", { ceiling: formatWholeUsd(spend.ceilingUsd) })}
        </span>
      );
  }
}

export const boardCardActionsButton = (key: string) =>
  document.querySelector<HTMLElement>(`[data-kanban-actions="${window.CSS.escape(key)}"] button`);

// Spreads the rest so a tooltip trigger can render through it with its own ref and handlers.
function CardLink({
  card,
  ...props
}: { readonly card: BoardLaneCard } & Omit<ComponentProps<"a">, "href" | "target">) {
  return card.orchestratorThreadId === null ? (
    <Link
      {...props}
      to="/board"
      search={{ environmentId: card.environmentId, slug: card.slug }}
      draggable={false}
    />
  ) : (
    <Link
      {...props}
      to="/$environmentId/$threadId"
      params={{ environmentId: card.environmentId, threadId: card.orchestratorThreadId }}
      draggable={false}
    />
  );
}

function RunningAgents({ card }: { readonly card: BoardLaneCard }) {
  const catalog = useAgentModelCatalog(card.environmentId);
  const messages = useMessages();
  const line = boardCardAgentsLine(card, catalog, messages);
  return line === null ? null : (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="mt-0.5 block min-w-0 truncate text-xs text-secondary-label tabular-nums" />
        }
      >
        {line}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-xs">
        {line}
      </TooltipPopup>
    </Tooltip>
  );
}

function ReopenMenuItem({ card }: { readonly card: BoardLaneCard }) {
  const gt = useGT();
  const requestReopen = use(ReopenInitiativeRequestContext);
  const { environmentId, slug, title, online } = card;
  const allowed = useAtomValue(runsAtoms.reopenInitiative.permissionAtom(environmentId)) === true;
  return (
    <MenuItem
      disabled={!online || !allowed || requestReopen === null}
      onClick={() => requestReopen?.({ environmentId, slug, title })}
    >
      {gt("Reopen…")}
    </MenuItem>
  );
}

export function BoardCard({
  card,
  board,
  machine,
  nowMs,
  idleAfterDays,
  held,
  onOpen,
  onNavigate,
  onMoveTo,
  onRemove,
  onClose,
}: {
  readonly card: BoardLaneCard;
  readonly board: PluginBoardState | undefined;
  readonly machine: EnvironmentMachineKind;
  readonly nowMs: number;
  readonly idleAfterDays: number;
  readonly held: boolean;
  /** Runs before the card's link follows, so a "moved itself" mark clears first. */
  readonly onOpen: (card: BoardLaneCard) => void;
  readonly onNavigate: (card: BoardLaneCard) => void;
  readonly onMoveTo: (card: BoardLaneCard, lane: PluginBoardLane) => void;
  readonly onRemove: (card: BoardLaneCard) => void;
  readonly onClose: (card: BoardLaneCard, kind: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const laneLabels = useBoardLaneLabels();
  const canMove =
    useAtomValue(runsAtoms.moveBoardInitiative.permissionAtom(card.environmentId)) === true;
  const canClose =
    useAtomValue(runsAtoms.closeInitiative.permissionAtom(card.environmentId)) === true;
  const writable = card.online && board !== undefined && board.unreadable === undefined;
  const open = card.lane !== "done" && !held;
  const actions: BoardLaneCardActions = {
    move: writable && canMove && open,
    close: writable && canClose && open,
    remove: writable && canMove && !held,
  };
  const dragData: BoardCardDragData = { card, actions };
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: boardLaneCardKey(card),
    data: dragData,
    disabled: !actions.move && !actions.close,
  });

  const status = boardCardStatus(card, nowMs, idleAfterDays);
  const waitsOnYou = boardCardWaitsOnYou(status);
  const offlineTooltip = gt("{machine} is offline. Moving and closing return when it reconnects.", {
    machine: card.environmentLabel,
  });

  const body = (
    <>
      <span className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 text-xs text-secondary-label pointer-coarse:pe-7">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <EnvironmentMachineIcon kind={machine} aria-hidden className="size-3" />
          {card.environmentLabel}
        </span>
        <span className="transition-opacity duration-150 pointer-fine:group-hover/kanban-card:opacity-0 pointer-fine:group-has-[[data-popup-open]]/kanban-card:opacity-0 pointer-fine:group-has-[[data-kanban-actions]_:focus-visible]/kanban-card:opacity-0">
          <StatusSlot status={status} nowMs={nowMs} />
        </span>
      </span>
      <span
        className={cn(
          "mt-1 block text-sm [overflow-wrap:anywhere]",
          waitsOnYou
            ? "font-medium text-foreground"
            : "text-foreground/75 group-hover/kanban-card:text-foreground group-has-[:focus-visible]/kanban-card:text-foreground",
        )}
      >
        {card.title}
      </span>
      <span className="mt-1 block text-xs text-secondary-label tabular-nums">
        <span className="whitespace-nowrap">
          {card.total === 0
            ? gt("No parts yet")
            : gt("{merged} of {total} merged", { merged: card.merged, total: card.total })}
        </span>
        {boardCardSpend(card).kind === "none" ? null : (
          <>
            <span aria-hidden className="mx-1">
              ·
            </span>
            <span className="whitespace-nowrap">
              <SpendItem card={card} />
            </span>
          </>
        )}
      </span>
      {card.agentsRunning.length > 0 ? <RunningAgents card={card} /> : null}
      {card.movedItselfFrom === null ? null : (
        <span className="mt-1.5 flex items-start gap-1 text-2xs text-muted-foreground">
          {gt("→ Moved itself from {lane}", { lane: laneLabels[card.movedItselfFrom] })}
        </span>
      )}
    </>
  );
  const linkClassName =
    "block rounded-lg px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const link = (
    <CardLink
      card={card}
      className={linkClassName}
      aria-describedby={actions.move || actions.close ? attributes["aria-describedby"] : undefined}
      onClick={() => onOpen(card)}
    >
      {body}
    </CardLink>
  );

  return (
    <li
      ref={setNodeRef}
      data-kanban-card={card.slug}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "group/kanban-card relative list-none rounded-lg border border-border/60 transition-colors duration-150 hover:bg-accent/40",
        isDragging ? "z-20 bg-accent shadow-lg" : "bg-card/30",
        !card.online && "opacity-64",
      )}
      {...listeners}
    >
      {card.online ? (
        link
      ) : (
        <Tooltip>
          <TooltipTrigger render={link} />
          <TooltipPopup side="top" className="max-w-xs">
            {offlineTooltip}
          </TooltipPopup>
        </Tooltip>
      )}
      <span
        data-kanban-actions={boardLaneCardKey(card)}
        // The portalled menu bubbles its presses here, where they would start a card drag.
        onPointerDown={(event) => event.stopPropagation()}
        className="absolute end-1.5 top-1.5 opacity-0 transition-opacity duration-150 group-hover/kanban-card:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100"
      >
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Actions for {title}", { title: card.title })}
              />
            }
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              onClick={() => {
                onOpen(card);
                onNavigate(card);
              }}
            >
              {card.orchestratorThreadId === null && card.lane !== "done"
                ? gt("Open")
                : gt("Open chat")}
            </MenuItem>
            {card.lane === "done" ? null : (
              <MenuSub>
                <MenuSubTrigger disabled={!actions.move && !actions.close}>
                  {gt("Move to")}
                </MenuSubTrigger>
                <MenuSubPopup>
                  {PLUGIN_BOARD_LANES.map((lane) => (
                    <MenuItem
                      key={lane}
                      disabled={
                        lane === card.lane || (lane === "done" ? !actions.close : !actions.move)
                      }
                      onClick={() => onMoveTo(card, lane)}
                    >
                      {laneLabels[lane]}
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
            )}
            <MenuItem disabled={!actions.remove} onClick={() => onRemove(card)}>
              {gt("Remove from board")}
            </MenuItem>
            {card.lane === "done" ? (
              <ReopenMenuItem card={card} />
            ) : (
              <>
                <MenuSeparator />
                <MenuItem disabled={!actions.close} onClick={() => onClose(card, "done")}>
                  {gt("Close…")}
                </MenuItem>
                <MenuItem
                  variant="destructive"
                  disabled={!actions.close}
                  onClick={() => onClose(card, "dropped")}
                >
                  {gt("Drop…")}
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}
