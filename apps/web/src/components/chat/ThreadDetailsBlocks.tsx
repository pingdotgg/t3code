import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { useGT, useMessages } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { memo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "../ui/portal-container";

import { updateClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "./threadDetailsPanelStyles";
import {
  moveThreadDetailsBlock,
  THREAD_DETAILS_BLOCKS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";

type Block = (typeof THREAD_DETAILS_BLOCKS)[number];

// A new items array re-renders every grip through the sortable context, and the card renders
// often, so each list of ids is reused while it stays the same.
const idsByKey = new Map<string, string[]>();
function sameIdsAsBefore(ids: string[]) {
  const key = ids.join(",");
  const known = idsByKey.get(key);
  if (known) return known;
  if (idsByKey.size > 64) idsByKey.clear();
  idsByKey.set(key, ids);
  return ids;
}

/** Renders the card's blocks in the saved order; each one drags by the grip in its left gutter. */
export function ThreadDetailsBlocks(props: {
  readonly order: ReadonlyArray<ThreadDetailsBlockId>;
  readonly blocks: Readonly<Record<ThreadDetailsBlockId, ReactNode>>;
  readonly density: "full" | "compact" | "essential";
}) {
  const gt = useGT();
  const m = useMessages();
  const portalContainer = usePortalContainer();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const listRef = useRef<HTMLDivElement>(null);
  const [hiddenWhileDragging, setHiddenWhileDragging] = useState<ReadonlySet<string>>(new Set());
  const [dragged, setDragged] = useState<Block | null>(null);
  const shown = props.order
    .filter((id) => props.blocks[id] !== null)
    .map((id) => THREAD_DETAILS_BLOCKS.find((block) => block.id === id)!);
  // Neighbors of one group share a section, as the card laid them out before blocks could move.
  const runs: Block[][] = [];
  for (const block of shown) {
    const last = runs.at(-1);
    if (last && block.group !== null && last[0]!.group === block.group) last.push(block);
    else runs.push([block]);
  }
  // A block that renders nothing is hidden by CSS. Left in the list, its zero-size box throws
  // its neighbors' drag offsets off the card, so a drag skips it. Content can come and go mid-drag.
  const syncHiddenBlocks = () => {
    const blocks = listRef.current?.querySelectorAll<HTMLElement>("[data-thread-details-block-id]");
    const hidden = [...(blocks ?? [])]
      .filter((block) => block.getClientRects().length === 0)
      .map((block) => block.dataset.threadDetailsBlockId!);
    setHiddenWhileDragging((current) =>
      current.size === hidden.length && hidden.every((id) => current.has(id))
        ? current
        : new Set(hidden),
    );
  };
  const handleDragEnd = (event: DragEndEvent) => {
    setHiddenWhileDragging(new Set());
    setDragged(null);
    if (event.over === null || event.active.id === event.over.id) return;
    updateClientSettings({
      threadDetailsOrder: moveThreadDetailsBlock(
        props.order,
        event.active.id as ThreadDetailsBlockId,
        event.over.id as ThreadDetailsBlockId,
      ),
    });
  };
  const groupTitles = { workspace: gt`Workspace`, versionControl: gt`Version Control` };
  const sortableIds = sameIdsAsBefore(
    shown.map((block) => block.id).filter((id) => !hiddenWhileDragging.has(id)),
  );
  const blockName = (id: string | number) => {
    const block = THREAD_DETAILS_BLOCKS.find((candidate) => candidate.id === id);
    return block ? m(block.label) : String(id);
  };

  return (
    <DndContext
      sensors={sensors}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt`To pick up a block, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
        },
        announcements: {
          onDragStart: ({ active }) => gt`Picked up ${{ item: blockName(active.id) }}.`,
          // dnd-kit calls this only when the target changes, so moving within one stays quiet.
          onDragOver: ({ active, over }) =>
            over === null
              ? undefined
              : over.id === active.id
                ? gt`${{ item: blockName(active.id) }} is back in its place.`
                : gt`${{ item: blockName(active.id) }} is over ${{ target: blockName(over.id) }}.`,
          onDragMove: () => undefined,
          onDragEnd: ({ active, over }) =>
            over === null || over.id === active.id
              ? gt`Put ${{ item: blockName(active.id) }} back.`
              : gt`Dropped ${{ item: blockName(active.id) }} at ${{ target: blockName(over.id) }}.`,
          onDragCancel: ({ active }) => gt`Put ${{ item: blockName(active.id) }} back.`,
        },
      }}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
      onDragStart={(event) => {
        syncHiddenBlocks();
        setDragged(THREAD_DETAILS_BLOCKS.find((block) => block.id === event.active.id) ?? null);
      }}
      onDragMove={syncHiddenBlocks}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        setHiddenWhileDragging(new Set());
        setDragged(null);
      }}
    >
      <SortableContext
        items={sortableIds}
        // Blocks stay put while dragging: sections, padding and dividers regroup on drop, which
        // shifting blocks across sections cannot show. A line marks where the block lands.
        strategy={() => null}
      >
        <div ref={listRef} className="contents [--details-gutter:--spacing(4)]">
          {runs.map((run, index) => {
            const group = run[0]!.group;
            const rows = run.map((block) => (
              // Plain DOM around the block: a wrapper component would re-render with every card render,
              // since the block's content is a new element each time. Only the grip uses the drag state.
              <div
                key={block.id}
                data-thread-details-block-id={block.id}
                className="group/block relative grid-cols-1 has-[>div:last-child:empty]:hidden has-[>button[data-dragging]]:opacity-40 has-data-thread-details-plain-row:grid"
              >
                <BlockGrip
                  block={block}
                  inset={group === null ? "section" : "row"}
                  disabled={hiddenWhileDragging.has(block.id)}
                />
                <div
                  data-thread-details-block
                  className="has-data-thread-details-plain-row:contents"
                >
                  {props.blocks[block.id]}
                </div>
              </div>
            ));
            return (
              <div
                // Stable while blocks move within a run, so the section keeps its children's state.
                key={
                  group === null
                    ? run[0]!.id
                    : `${group}-${runs.slice(0, index).filter((other) => other[0]!.group === group).length}`
                }
                data-thread-details-unit
                // A unit hides when its blocks render nothing; a divider follows only a unit that shows.
                className={cn(
                  "not-has-[[data-thread-details-block]:not(:empty)]:hidden",
                  (group !== "versionControl" || props.density === "full") &&
                    "border-border/65 [[data-thread-details-unit]:has([data-thread-details-block]:not(:empty))~&]:border-t",
                )}
              >
                {group === null ? (
                  rows
                ) : (
                  <ThreadDetailsSection
                    headingId={`thread-details-${run[0]!.id}-group-heading`}
                    title={groupTitles[group]}
                    showHeading={false}
                    separated={false}
                  >
                    <div className="flex flex-col">{rows}</div>
                  </ThreadDetailsSection>
                )}
              </div>
            );
          })}
        </div>
      </SortableContext>
      {/* The popover positions with a transform, which would offset a fixed overlay inside it. */}
      {createPortal(
        <DragOverlay dropAnimation={null} zIndex={100} modifiers={[restrictToVerticalAxis]}>
          {dragged ? (
            <div
              className={cn(
                THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                "flex w-fit items-center border-border/65 bg-popover shadow-md",
              )}
            >
              <GripVerticalIcon className="size-3 text-muted-foreground" aria-hidden />
              {m(dragged.label)}
            </div>
          ) : null}
        </DragOverlay>,
        portalContainer ?? document.body,
      )}
    </DndContext>
  );
}

// Memoized: grips are built in a loop, where the compiler cannot cache their elements.
const BlockGrip = memo(function BlockGrip(props: {
  readonly block: Block;
  readonly inset: "section" | "row";
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    isDragging,
    isOver,
    index,
    activeIndex,
  } = useSortable({
    id: props.block.id,
    disabled: { draggable: props.disabled, droppable: props.disabled },
  });
  return (
    <>
      {isOver && !isDragging ? (
        <div
          data-thread-details-drop-line
          aria-hidden
          // A block moved down lands after its target, and one moved up lands before it.
          className={cn(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary",
            activeIndex < index ? "-bottom-px" : "-top-px",
          )}
        />
      ) : null}
      <button
        type="button"
        ref={(node) => {
          setActivatorNodeRef(node);
          // The block moves as a whole, so the sortable node is the block around the grip.
          setNodeRef(node?.parentElement ?? null);
        }}
        data-dragging={isDragging || undefined}
        // Inline: the grip must stay out of flow even without styles, or it skews the card's measured height.
        style={{ position: "absolute" }}
        {...attributes}
        {...listeners}
        aria-label={gt`Move ${{ name: m(props.block.label) }}`}
        className={cn(
          "z-10 flex h-8 w-(--details-gutter) cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/70 opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/block:opacity-100 active:cursor-grabbing pointer-coarse:hidden",
          // A section's grip centers on its first row, which is 24px tall in compact sections.
          // Plain rows include the px-2.5 before the icon or text in the grip's width. The first
          // grid row follows wrapped text without counting any actions below it.
          props.inset === "section"
            ? "start-0 top-2 group-has-[[data-thread-details-compact-rows]]/block:h-6"
            : "-start-(--details-gutter) top-0 row-[1/2] group-has-data-thread-details-plain-row/block:h-full group-has-data-thread-details-plain-row/block:w-[calc(var(--details-gutter)+--spacing(2.5))]",
          isDragging && "opacity-100",
        )}
      >
        <GripVerticalIcon className="size-3" aria-hidden />
      </button>
    </>
  );
});
