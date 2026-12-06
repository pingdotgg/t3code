import {
  DndContext,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type Over,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, type SortableData } from "@dnd-kit/sortable";
import {
  PLUGIN_BOARD_DONE_DAYS,
  PLUGIN_BOARD_LANES,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type PluginBoardEdit,
  type PluginBoardLane,
  type PluginBoardState,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";

import {
  BoardCard,
  boardCardActionsButton,
  boardLaneCardKey,
  type BoardCardDragData,
} from "./BoardCard";
import { boardDropAction } from "./board.logic";
import {
  BOARD_LANE_VISIBILITY_THRESHOLD,
  boardFoldScrollTarget,
  boardFoldSides,
  type BoardFoldSides,
} from "./boardFold.logic";
import { BoardFoldRow } from "./BoardFoldRow";
import type { BoardLaneCard } from "./boardList.logic";
import { useBoardLaneLabels } from "./boardLook";

/** Idle days when the environment leaves quiet-tucking unset. */
export const DEFAULT_IDLE_DAYS = 7;

export type BoardLanes = Record<PluginBoardLane, ReadonlyArray<BoardLaneCard>>;

const noFoldedLanes: BoardFoldSides = { left: [], right: [] };
const laneElement = (grid: HTMLElement, lane: PluginBoardLane) =>
  grid.querySelector<HTMLElement>(`[data-kanban-column="${lane}"]`);
const laneViewport = (grid: HTMLElement) =>
  grid.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');

interface LaneDropData {
  readonly lane: PluginBoardLane;
}

const followNoLink = (event: MouseEvent) => event.preventDefault();

// dnd-kit stops the click that ends a drag before React sees it but leaves its default action, and
// the release lands on the dragged card's own link, which would follow it.
function blockLinkAfterDrag() {
  window.addEventListener("click", followNoLink, { capture: true });
}

function releaseLinkAfterDrag() {
  // dnd-kit lifts its own click guard on the next task, once the release's click has fired.
  setTimeout(() => window.removeEventListener("click", followNoLink, { capture: true }), 0);
}

function dragData(active: Active): BoardCardDragData | undefined {
  return active.data.current as BoardCardDragData | undefined;
}

function overLaneOf(over: Over | null): PluginBoardLane | null {
  const data = over?.data.current as Partial<BoardCardDragData & LaneDropData> | undefined;
  return data?.card?.lane ?? data?.lane ?? null;
}

// A gap or the header of the card's own lane hits only the lane, which sorting cannot place, so
// answer with the card whose slot is at the pointer.
const placeInOwnLane: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const card = dragData(args.active)?.card;
  const pointer = args.pointerCoordinates;
  const sortable = (args.active.data.current as Partial<SortableData> | undefined)?.sortable;
  if (pointer === null || sortable === undefined || hits[0]?.id !== `lane:${card?.lane}`) {
    return hits;
  }
  const slots = sortable.items.flatMap((id) => {
    const rect = args.droppableRects.get(id);
    return rect === undefined ? [] : [{ id, middle: rect.top + rect.height / 2 }];
  });
  const above = slots.filter(({ id, middle }) => id !== args.active.id && middle < pointer.y);
  const slot = slots[above.length];
  return slot === undefined ? hits : [{ id: slot.id }];
};

/** Where a drop lands, as the card's index in its lane once it has left its old place. */
function dropTarget(
  card: BoardLaneCard,
  active: Active,
  over: Over,
  lanes: BoardLanes,
): { lane: PluginBoardLane; index: number } | null {
  const data = over.data.current as Partial<BoardCardDragData & LaneDropData> | undefined;
  if (data?.card === undefined) {
    if (data?.lane === undefined) return null;
    return { lane: data.lane, index: lanes[data.lane].length };
  }
  const overCard = data.card;
  const overIndex = lanes[overCard.lane].findIndex(
    (other) => boardLaneCardKey(other) === boardLaneCardKey(overCard),
  );
  if (overIndex === -1) return { lane: overCard.lane, index: lanes[overCard.lane].length };
  if (overCard.lane === card.lane) return { lane: overCard.lane, index: overIndex };
  const dragged = active.rect.current.translated;
  const below =
    dragged !== null && dragged.top + dragged.height / 2 > over.rect.top + over.rect.height / 2;
  return { lane: overCard.lane, index: overIndex + (below ? 1 : 0) };
}

function Lane({
  lane,
  label,
  cards,
  highlighted,
  children,
}: {
  readonly lane: PluginBoardLane;
  readonly label: string;
  readonly cards: ReadonlyArray<BoardLaneCard>;
  readonly highlighted: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const data: LaneDropData = { lane };
  const { setNodeRef } = useDroppable({ id: `lane:${lane}`, data });
  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      data-kanban-column={lane}
      tabIndex={-1}
      className={cn(
        "-mx-1 flex min-w-0 flex-col rounded-lg px-1 pb-1 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        highlighted && "bg-muted/40",
      )}
    >
      <h2 className="flex h-8 items-center gap-2 px-1 text-xs font-medium text-sidebar-muted-foreground">
        {label}
        <span className="font-normal tabular-nums">{cards.length}</span>
      </h2>
      <SortableContext items={cards.map(boardLaneCardKey)} strategy={verticalListSortingStrategy}>
        <ul className="flex min-h-16 flex-col gap-1.5">{children}</ul>
      </SortableContext>
      {lane === "done" ? (
        <p className="px-1 pt-2 text-2xs text-muted-foreground">
          {gt("Cards leave Done after {count} days.", { count: PLUGIN_BOARD_DONE_DAYS })}
        </p>
      ) : null}
    </section>
  );
}

export function KanbanBoard({
  lanes,
  heldKeys,
  boards,
  machines,
  idleAfterDays,
  nowMs,
  onEdit,
  onCloseRequest,
  onOpen,
  onNavigate,
}: {
  readonly lanes: BoardLanes;
  /** Cards shown in Done, newest first, though the snapshot still has them elsewhere. */
  readonly heldKeys: ReadonlyArray<string>;
  readonly boards: ReadonlyMap<EnvironmentId, PluginBoardState | undefined>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly idleAfterDays: ReadonlyMap<EnvironmentId, number>;
  readonly nowMs: number;
  readonly onEdit: (card: BoardLaneCard, edit: PluginBoardEdit) => void;
  readonly onCloseRequest: (
    card: BoardLaneCard,
    kind: "done" | "dropped",
    holdInDone: boolean,
  ) => void;
  readonly onOpen: (card: BoardLaneCard) => void;
  readonly onNavigate: (card: BoardLaneCard) => void;
}) {
  const gt = useGT();
  const labels = useBoardLaneLabels();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [overLane, setOverLane] = useState<PluginBoardLane | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(noFoldedLanes);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the scroll viewport before paint and observes lane visibility
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const viewport = grid && laneViewport(grid);
    if (grid === null || viewport === null) return;
    viewport.scrollLeft = viewport.scrollWidth;

    const targets = PLUGIN_BOARD_LANES.flatMap((lane) => {
      const node = laneElement(grid, lane);
      return node === null ? [] : [{ lane, node }];
    });
    const ratios = new Map<Element, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) ratios.set(entry.target, entry.intersectionRatio);
        const root = viewport.getBoundingClientRect();
        const next = boardFoldSides(
          targets.flatMap(({ lane, node }) => {
            const ratio = ratios.get(node);
            if (ratio === undefined) return [];
            const { left, right } = node.getBoundingClientRect();
            return [{ lane, ratio, center: (left + right) / 2 }];
          }),
          (root.left + root.right) / 2,
        );
        setFolded((current) =>
          current.left.join() === next.left.join() && current.right.join() === next.right.join()
            ? current
            : next,
        );
      },
      { root: viewport, threshold: BOARD_LANE_VISIBILITY_THRESHOLD },
    );
    for (const { node } of targets) observer.observe(node);
    return () => observer.disconnect();
  }, []);

  function revealLane(lane: PluginBoardLane, side: keyof BoardFoldSides) {
    const grid = gridRef.current;
    const viewport = grid && laneViewport(grid);
    if (grid === null || viewport === null) return;
    const target = laneElement(grid, lane);
    if (target === null) return;

    const origin = viewport.getBoundingClientRect().left - viewport.scrollLeft;
    const bounds = PLUGIN_BOARD_LANES.flatMap((id) => {
      const rect = laneElement(grid, id)?.getBoundingClientRect();
      return rect === undefined
        ? []
        : [{ lane: id, left: rect.left - origin, right: rect.right - origin }];
    });
    const left = boardFoldScrollTarget(
      bounds,
      lane,
      side,
      viewport.clientWidth,
      viewport.scrollWidth - viewport.clientWidth,
    );
    if (left === null) return;

    viewport.scrollTo({
      left,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
    target.focus({ preventScroll: true, focusVisible: true });
  }

  const openCards = PLUGIN_BOARD_LANES.flatMap((lane) => (lane === "done" ? [] : lanes[lane]));
  const held = new Set(
    heldKeys.flatMap((key) => openCards.filter((card) => boardLaneCardKey(card) === key)),
  );
  const unheld = (lane: PluginBoardLane) => lanes[lane].filter((card) => !held.has(card));
  const shown: BoardLanes = {
    parked: unheld("parked"),
    later: unheld("later"),
    next: unheld("next"),
    now: unheld("now"),
    done: [...held, ...lanes.done],
  };

  // The snapshot that moves or removes a card unmounts the menu trigger holding focus.
  const refocus = useRef<{
    readonly key: string;
    readonly from: PluginBoardLane;
    readonly to: PluginBoardLane | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus once a snapshot has remounted or dropped the card
  useLayoutEffect(() => {
    const pending = refocus.current;
    if (pending === null) return;
    const lane =
      PLUGIN_BOARD_LANES.find((id) =>
        shown[id].some((card) => boardLaneCardKey(card) === pending.key),
      ) ?? null;
    if (lane !== pending.to) return;
    refocus.current = null;
    // Focus anywhere but the body means the person has moved on.
    if (document.activeElement !== document.body) return;
    if (pending.to !== null) boardCardActionsButton(pending.key)?.focus();
    else if (gridRef.current !== null) laneElement(gridRef.current, pending.from)?.focus();
  });

  const moveTo = (card: BoardLaneCard, lane: PluginBoardLane) => {
    const drop = boardDropAction(card, { lane, index: lanes[lane].length }, lanes);
    if (drop.kind === "close") onCloseRequest(card, "done", true);
    else if (drop.kind === "move" && drop.edit.kind === "move") {
      refocus.current = { key: boardLaneCardKey(card), from: card.lane, to: lane };
      // A queued move is sent after this snapshot is stale, so "the end" cannot be a counted index.
      onEdit(card, { ...drop.edit, index: Number.MAX_SAFE_INTEGER });
    }
  };

  const remove = (card: BoardLaneCard) => {
    refocus.current = { key: boardLaneCardKey(card), from: card.lane, to: null };
    onEdit(card, { kind: "remove", slug: card.slug });
  };

  const titleOf = (active: Active) => dragData(active)?.card.title ?? "";
  const announcements: Announcements = {
    onDragStart: ({ active }) => gt("Picked up {title}.", { title: titleOf(active) }),
    onDragOver: ({ active, over }) => {
      const lane = overLaneOf(over);
      return lane === null
        ? gt("{title} is not over a column.", { title: titleOf(active) })
        : gt("{title} is over {section}.", { title: titleOf(active), section: labels[lane] });
    },
    onDragEnd: ({ active, over }) => {
      const lane = overLaneOf(over);
      return lane === null
        ? gt("{title} was put back.", { title: titleOf(active) })
        : gt("{title} was dropped on {section}.", {
            title: titleOf(active),
            section: labels[lane],
          });
    },
    onDragCancel: ({ active }) => gt("{title} was put back.", { title: titleOf(active) }),
  };

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    const data = dragData(active);
    if (data === undefined || over === null) return;
    const target = dropTarget(data.card, active, over, lanes);
    if (target === null) return;
    const drop = boardDropAction(data.card, target, lanes);
    if (drop.kind === "close") {
      if (data.actions.close) onCloseRequest(data.card, "done", true);
    } else if (drop.kind === "move" && data.actions.move) {
      onEdit(data.card, drop.edit);
    }
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={placeInOwnLane}
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: gt("To move an initiative with the keyboard, use its actions menu."),
        },
      }}
      onDragStart={blockLinkAfterDrag}
      onDragOver={({ over }) => setOverLane(overLaneOf(over))}
      onDragCancel={() => {
        releaseLinkAfterDrag();
        setOverLane(null);
      }}
      onDragEnd={(event) => {
        releaseLinkAfterDrag();
        setOverLane(null);
        handleDragEnd(event);
      }}
    >
      <div className="@container/board -mx-1 flex min-w-0 flex-col">
        {PLUGIN_BOARD_LANES.some((lane) => shown[lane].length > 0) ? (
          <BoardFoldRow
            folded={folded}
            labels={labels}
            count={(lane) => shown[lane].length}
            onReveal={revealLane}
          />
        ) : null}
        <ScrollArea scrollFade scrollFadePadding={false} className="h-auto">
          <div
            ref={gridRef}
            className="grid w-max auto-cols-[max(1px,100cqw-1.75rem)] grid-flow-col gap-3 px-1 pb-2 @min-[456px]/board:auto-cols-[calc((100cqw-2.5rem)/2)] @min-[676px]/board:auto-cols-[calc((100cqw-3.25rem)/3)] @min-[896px]/board:auto-cols-[calc((100cqw-4rem)/4)] @min-[1096px]/board:auto-cols-[calc((100cqw-3.5rem)/5)]"
          >
            {PLUGIN_BOARD_LANES.map((lane) => (
              <Lane
                key={lane}
                lane={lane}
                label={labels[lane]}
                cards={shown[lane]}
                highlighted={overLane === lane}
              >
                {shown[lane].map((card) => (
                  <BoardCard
                    key={boardLaneCardKey(card)}
                    card={card}
                    board={boards.get(card.environmentId)}
                    machine={machines.get(card.environmentId) ?? "server"}
                    nowMs={nowMs}
                    idleAfterDays={idleAfterDays.get(card.environmentId) ?? DEFAULT_IDLE_DAYS}
                    held={held.has(card)}
                    onOpen={onOpen}
                    onNavigate={onNavigate}
                    onMoveTo={moveTo}
                    onRemove={remove}
                    onClose={(target, kind) => onCloseRequest(target, kind, false)}
                  />
                ))}
              </Lane>
            ))}
          </div>
        </ScrollArea>
      </div>
    </DndContext>
  );
}
