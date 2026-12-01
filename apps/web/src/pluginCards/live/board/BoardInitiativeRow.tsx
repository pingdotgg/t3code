import { useAtomValue } from "@effect/atom-react";
import { useDraggable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import type { PluginBoardColumn, PluginBoardState } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleAlertIcon, CloudOffIcon, EllipsisIcon, HandIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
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
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { runsAtoms } from "~/rpc/runs";
import { formatDateTimeTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";

import { BOARD_COLUMNS, boardCardActions, pairHealth, type BoardCardActions } from "./board.logic";
import type { BoardCard } from "./boardList.logic";

export interface BoardDragData {
  readonly card: BoardCard;
  readonly actions: BoardCardActions;
}

export interface BoardRowWave {
  readonly current: number;
  readonly total: number;
}

export function useBoardColumnLabels(): Readonly<Record<PluginBoardColumn, string>> {
  const gt = useGT();
  return {
    now: gt("Now", { $context: "board column" }),
    next: gt("Next", { $context: "board column" }),
    later: gt("Later", { $context: "board column" }),
    parked: gt("Parked", { $context: "board column" }),
  };
}

interface MetaItem {
  readonly key: string;
  readonly node: ReactNode;
}

function MetaLine({ items }: { readonly items: ReadonlyArray<MetaItem> }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-secondary-label group-hover/board-row:text-foreground/80">
      {items.map(({ key, node }, index) => (
        <Fragment key={key}>
          {index > 0 ? <span aria-hidden>·</span> : null}
          {node}
        </Fragment>
      ))}
    </span>
  );
}

export function BoardInitiativeRow({
  card,
  board,
  wave,
  environmentLabel,
  showEnvironment,
  nowMs,
  onMove,
  onClose,
}: {
  readonly card: BoardCard;
  readonly board: PluginBoardState | undefined;
  readonly wave: BoardRowWave | null;
  readonly environmentLabel: string;
  readonly showEnvironment: boolean;
  readonly nowMs: number;
  readonly onMove: (card: BoardCard, column: PluginBoardColumn) => void;
  readonly onClose: (card: BoardCard, kind: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const columnLabels = useBoardColumnLabels();
  const canMove =
    useAtomValue(runsAtoms.moveBoardInitiative.permissionAtom(card.environmentId)) === true;
  const canClose =
    useAtomValue(runsAtoms.closeInitiative.permissionAtom(card.environmentId)) === true;
  const actions = boardCardActions({ card, board, canMove, canClose });
  const dragData: BoardDragData = { card, actions };
  const { listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.key,
    data: dragData,
    disabled: !actions.move && !actions.close,
  });
  const open = () =>
    void navigate({
      to: "/board",
      search: { environmentId: card.environmentId, slug: card.slug },
    });
  const activity =
    card.activityAt === null ? null : formatRelativeTimeLabel(card.activityAt, nowMs) || null;
  const { closed } = card;

  const meta: MetaItem[] = [];
  if (closed !== null) {
    const hasNote = closed.note !== null && closed.note !== "";
    const outcomeBadge = (
      <Badge
        variant={
          closed.outcome === "verified"
            ? "success"
            : closed.outcome === "unverified"
              ? "warning"
              : "secondary"
        }
      >
        {closed.outcome === "verified"
          ? gt("Verified")
          : closed.outcome === "unverified"
            ? gt("Unverified")
            : gt("Dropped", { $context: "initiative outcome" })}
      </Badge>
    );
    meta.push({
      key: "outcome",
      node: hasNote ? (
        <Tooltip>
          <TooltipTrigger render={<span className="shrink-0" />}>{outcomeBadge}</TooltipTrigger>
          <TooltipPopup side="top" className="max-w-sm whitespace-pre-wrap">
            {closed.note}
          </TooltipPopup>
        </Tooltip>
      ) : (
        outcomeBadge
      ),
    });
    if (closed.closedAt !== null) {
      meta.push({ key: "closed", node: formatDateTimeTimestamp(closed.closedAt, timestampFormat) });
    }
    if (hasNote) {
      meta.push({ key: "note", node: <span className="min-w-0 truncate">{closed.note}</span> });
    }
  } else {
    if (card.partsFailing > 0) {
      meta.push({
        key: "failing",
        node: (
          <span className="flex items-center gap-1 text-destructive-foreground">
            <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
            {gt("{count, plural, one {# part failing} other {# parts failing}}", {
              count: card.partsFailing,
            })}
          </span>
        ),
      });
    }
    if (wave !== null && wave.total > 0) {
      meta.push({
        key: "wave",
        node: gt("Wave {current} of {total}", { current: wave.current, total: wave.total }),
      });
    }
    if (card.partsTotal > 0) {
      meta.push({
        key: "parts",
        node: gt("{merged} of {total} parts merged", {
          merged: card.partsMerged,
          total: card.partsTotal,
        }),
      });
    }
    const health = pairHealth(card.pairState, card.pairFlags);
    if (health === "degraded") {
      meta.push({ key: "pair", node: <Badge variant="warning">{gt("Pair degraded")}</Badge> });
    } else if (health !== null && health !== "healthy") {
      meta.push({
        key: "pair",
        node: {
          late: gt("Pair check-in late"),
          maintenance: gt("Pair in maintenance"),
          closing: gt("Pair closing"),
        }[health],
      });
    }
    if (card.waitingDecisions > 0) {
      meta.push({
        key: "decisions",
        node: (
          <span className="flex items-center gap-1 text-warning-foreground">
            <HandIcon aria-hidden className="size-4 shrink-0" />
            {gt("{count, plural, one {# decision waiting} other {# decisions waiting}}", {
              count: card.waitingDecisions,
            })}
          </span>
        ),
      });
    }
    meta.push({ key: "activity", node: activity ?? gt("No activity yet") });
  }

  return (
    <li
      ref={setNodeRef}
      style={transform === null ? undefined : { transform: CSS.Translate.toString(transform) }}
      className={cn("list-none", isDragging && "relative z-10")}
    >
      <div
        {...listeners}
        className={cn(
          "group/board-row flex min-w-0 items-center gap-1 rounded-md pe-1 hover:bg-accent",
          isDragging && "bg-accent",
          !card.interactive && "opacity-64",
        )}
      >
        <Link
          to="/board"
          search={{ environmentId: card.environmentId, slug: card.slug }}
          draggable={false}
          className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2.5 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="min-w-0 truncate text-sm text-foreground/75 group-hover/board-row:text-foreground" />
                }
              >
                {card.title}
              </TooltipTrigger>
              <TooltipPopup side="top" className="max-w-sm">
                {card.title}
              </TooltipPopup>
            </Tooltip>
            {showEnvironment ? (
              <span className="max-w-[8rem] shrink-0 truncate text-xs text-secondary-label group-hover/board-row:text-foreground/80">
                {environmentLabel}
              </span>
            ) : null}
          </span>
          <MetaLine items={meta} />
        </Link>
        {card.interactive ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  aria-label={gt("{environment} is offline", { environment: environmentLabel })}
                  className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <CloudOffIcon aria-hidden className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {gt("{environment} is offline. Moving and closing return when it reconnects.", {
                environment: environmentLabel,
              })}
            </TooltipPopup>
          </Tooltip>
        )}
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
            <MenuItem onClick={open}>{gt("Open")}</MenuItem>
            {closed === null ? (
              <>
                <MenuSub>
                  <MenuSubTrigger disabled={!actions.move}>{gt("Move to")}</MenuSubTrigger>
                  <MenuSubPopup>
                    {BOARD_COLUMNS.map((column) => (
                      <MenuItem
                        key={column}
                        disabled={column === card.column}
                        onClick={() => onMove(card, column)}
                      >
                        {columnLabels[column]}
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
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
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </li>
  );
}
