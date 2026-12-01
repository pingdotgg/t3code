import {
  DndContext,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type DragEndEvent,
  type Over,
} from "@dnd-kit/core";
import type { EnvironmentId, PluginBoardColumn, PluginBoardState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { cn } from "~/lib/utils";

import {
  BoardInitiativeRow,
  useBoardColumnLabels,
  type BoardDragData,
  type BoardRowWave,
} from "./BoardInitiativeRow";
import { boardDropAction } from "./board.logic";
import type { BoardCard, BoardSectionId } from "./boardList.logic";

const SECTIONS: ReadonlyArray<BoardSectionId> = [
  "now",
  "next",
  "later",
  "parked",
  "quiet",
  "done",
  "dropped",
];

const followNoLink = (event: MouseEvent) => event.preventDefault();

// dnd-kit stops the click that ends a drag before React sees it but leaves its default action, and
// the release lands on the dragged row's own link, which would load the initiative as a new page.
function blockLinkAfterDrag() {
  window.addEventListener("click", followNoLink, { capture: true });
}

function releaseLinkAfterDrag() {
  // dnd-kit lifts its own click guard on the next task, once the release's click has fired.
  setTimeout(() => window.removeEventListener("click", followNoLink, { capture: true }), 0);
}

const INITIALLY_EXPANDED: Readonly<Record<BoardSectionId, boolean>> = {
  now: true,
  next: true,
  later: true,
  parked: true,
  quiet: false,
  done: false,
  dropped: false,
};

function BoardSection({
  id,
  label,
  count,
  expanded,
  onToggle,
  children,
}: {
  readonly id: BoardSectionId;
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  // Quiet is derived from activity, so nothing can be placed there.
  const { setNodeRef, isOver } = useDroppable({ id, disabled: id === "quiet" });
  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      className={cn("rounded-md transition-colors duration-150", isOver && "bg-muted/40")}
    >
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={onToggle}
        accessory={<span className="font-normal tabular-nums">{count}</span>}
      >
        {label}
      </CollapsibleSectionHeader>
      {expanded && count > 0 ? <ul className="flex flex-col">{children}</ul> : null}
    </section>
  );
}

export function BoardList({
  cards,
  boards,
  waves,
  environmentLabels,
  showEnvironment,
  nowMs,
  onMove,
  onClose,
}: {
  readonly cards: ReadonlyArray<BoardCard>;
  readonly boards: ReadonlyMap<EnvironmentId, PluginBoardState | undefined>;
  readonly waves: ReadonlyMap<EnvironmentId, ReadonlyMap<string, BoardRowWave>>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly showEnvironment: boolean;
  readonly nowMs: number;
  readonly onMove: (card: BoardCard, column: PluginBoardColumn) => void;
  readonly onClose: (card: BoardCard, kind: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const columnLabels = useBoardColumnLabels();
  const [expanded, setExpanded] = useState(INITIALLY_EXPANDED);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const labels: Readonly<Record<BoardSectionId, string>> = {
    ...columnLabels,
    quiet: gt("Quiet", { $context: "board section of idle initiatives" }),
    done: gt("Done", { $context: "board section of closed initiatives" }),
    dropped: gt("Dropped", { $context: "board section of dropped initiatives" }),
  };

  const bySection = new Map<BoardSectionId, BoardCard[]>();
  for (const card of cards) {
    const list = bySection.get(card.section);
    if (list === undefined) bySection.set(card.section, [card]);
    else list.push(card);
  }

  const titleOf = (active: Active) =>
    (active.data.current as BoardDragData | undefined)?.card.title;
  const sectionOf = (over: Over | null) => SECTIONS.find((id) => id === over?.id);
  const announcements: Announcements = {
    onDragStart: ({ active }) => gt("Picked up {title}.", { title: titleOf(active) ?? "" }),
    onDragOver: ({ active, over }) => {
      const section = sectionOf(over);
      return section === undefined
        ? gt("{title} is not over a section.", { title: titleOf(active) ?? "" })
        : gt("{title} is over {section}.", {
            title: titleOf(active) ?? "",
            section: labels[section],
          });
    },
    onDragEnd: ({ active, over }) => {
      const section = sectionOf(over);
      return section === undefined
        ? gt("{title} was put back.", { title: titleOf(active) ?? "" })
        : gt("{title} was dropped on {section}.", {
            title: titleOf(active) ?? "",
            section: labels[section],
          });
    },
    onDragCancel: ({ active }) => gt("{title} was put back.", { title: titleOf(active) ?? "" }),
  };

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null) return;
    const data = active.data.current as BoardDragData | undefined;
    if (data === undefined) return;
    const section = sectionOf(over);
    if (section === undefined) return;
    const drop = boardDropAction(data.card, section);
    if (drop === null) return;
    if (drop.kind === "move") {
      if (data.actions.move) onMove(data.card, drop.column);
      return;
    }
    if (data.actions.close) onClose(data.card, drop.closeKind);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: gt("To move an initiative with the keyboard, use its actions menu."),
        },
      }}
      onDragStart={blockLinkAfterDrag}
      onDragCancel={releaseLinkAfterDrag}
      onDragEnd={(event) => {
        releaseLinkAfterDrag();
        handleDragEnd(event);
      }}
    >
      <div className="flex flex-col gap-1">
        {SECTIONS.map((section) => {
          const sectionCards = bySection.get(section) ?? [];
          return (
            <BoardSection
              key={section}
              id={section}
              label={labels[section]}
              count={sectionCards.length}
              expanded={expanded[section]}
              onToggle={() =>
                setExpanded((current) => ({ ...current, [section]: !current[section] }))
              }
            >
              {sectionCards.map((card) => (
                <BoardInitiativeRow
                  key={card.key}
                  card={card}
                  board={boards.get(card.environmentId)}
                  wave={waves.get(card.environmentId)?.get(card.slug) ?? null}
                  environmentLabel={environmentLabels.get(card.environmentId) ?? card.environmentId}
                  showEnvironment={showEnvironment}
                  nowMs={nowMs}
                  onMove={onMove}
                  onClose={onClose}
                />
              ))}
            </BoardSection>
          );
        })}
      </div>
    </DndContext>
  );
}
