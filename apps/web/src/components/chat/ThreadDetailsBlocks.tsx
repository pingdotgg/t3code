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
import { useGT, useMessages, type Msg } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "../ui/portal-container";

import { updateClientSettings } from "../../hooks/useSettings";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "./threadDetailsPanelStyles";
import {
  moveThreadDetailsBlock,
  THREAD_DETAILS_BLOCKS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";

export interface DetailsBlockDefinition<Id extends string = string> {
  readonly id: Id;
  readonly group: "workspace" | "versionControl" | null;
  readonly label: string | Msg;
}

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
export function ThreadDetailsBlocks<Id extends string = ThreadDetailsBlockId>(props: {
  readonly order: ReadonlyArray<Id>;
  readonly blocks: Readonly<Record<Id, ReactNode>>;
  readonly density: "full" | "compact" | "essential";
  readonly definitions?: ReadonlyArray<DetailsBlockDefinition<Id>>;
  readonly onMoveBlock?: (activeId: Id, overId: Id) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const portalContainer = usePortalContainer();
  const definitions = (props.definitions ?? THREAD_DETAILS_BLOCKS) as ReadonlyArray<
    DetailsBlockDefinition<Id>
  >;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const listRef = useRef<HTMLDivElement>(null);
  const [populatedBlocks, setPopulatedBlocks] = useState<ReadonlySet<string>>(() => new Set());
  const [hiddenWhileDragging, setHiddenWhileDragging] = useState<ReadonlySet<string>>(new Set());
  const [dragged, setDragged] = useState<DetailsBlockDefinition<Id> | null>(null);
  const shown = props.order
    .filter((id) => props.blocks[id] !== null)
    .map((id) => definitions.find((block) => block.id === id)!);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks non-empty block DOM nodes via MutationObserver and ResizeObserver so empty blocks never mount drag grips
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const syncPopulatedBlocks = () => {
      const hostVisible = (list.parentElement?.getClientRects().length ?? 0) > 0;
      const next = new Set<string>();
      for (const block of list.querySelectorAll<HTMLElement>("[data-thread-details-block-id]")) {
        const id = block.dataset.threadDetailsBlockId;
        const content = block.querySelector<HTMLElement>(":scope > [data-thread-details-block]");
        if (!id || !content) continue;
        const hasContent =
          content.childElementCount > 0 || (content.textContent?.trim().length ?? 0) > 0;
        if (!hasContent) continue;
        if (hostVisible && content.getBoundingClientRect().height === 0) continue;
        next.add(id);
      }
      setPopulatedBlocks((current) =>
        current.size === next.size && [...next].every((id) => current.has(id)) ? current : next,
      );
    };
    syncPopulatedBlocks();
    const observer = new MutationObserver(syncPopulatedBlocks);
    observer.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "class", "style"],
    });
    const host = list.parentElement;
    const stopResize = host ? observeResize(host, syncPopulatedBlocks) : undefined;
    return () => {
      observer.disconnect();
      stopResize?.();
    };
  }, []);
  // Neighbors of one group share a section, as the card laid them out before blocks could move.
  const runs: DetailsBlockDefinition<Id>[][] = [];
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
    if (props.onMoveBlock) {
      props.onMoveBlock(event.active.id as Id, event.over.id as Id);
      return;
    }
    updateClientSettings({
      threadDetailsOrder: moveThreadDetailsBlock(
        props.order as ReadonlyArray<ThreadDetailsBlockId>,
        event.active.id as ThreadDetailsBlockId,
        event.over.id as ThreadDetailsBlockId,
      ),
    });
  };
  const groupTitles = { workspace: gt`Workspace`, versionControl: gt`Version Control` };
  const sortableIds = sameIdsAsBefore(
    shown
      .map((block) => block.id)
      .filter((id) => populatedBlocks.has(id) && !hiddenWhileDragging.has(id)),
  );
  const blockName = (id: string | number) => {
    const block = definitions.find((candidate) => candidate.id === id);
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
        setDragged(definitions.find((block) => block.id === event.active.id) ?? null);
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
        <div ref={listRef} className="contents">
          {runs.map((run, index) => {
            const group = run[0]!.group;
            const rows = run.map((block) => (
              // Plain DOM around the block: a wrapper component would re-render with every card render,
              // since the block's content is a new element each time. Only the grip uses the drag state.
              <div
                key={block.id}
                data-thread-details-block-id={block.id}
                className="group/block relative has-[>[data-thread-details-block]:empty]:hidden has-[>button[data-dragging]]:opacity-40"
              >
                <div data-thread-details-block>{props.blocks[block.id]}</div>
                {populatedBlocks.has(block.id) ? (
                  <BlockGrip
                    block={block}
                    inset={group === null ? "section" : "row"}
                    disabled={hiddenWhileDragging.has(block.id)}
                  />
                ) : null}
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
                // `:not(:empty)` instead of `>*` makes WebKit restyle the page for each added icon.
                className={cn(
                  "not-has-[[data-thread-details-block]>*]:hidden",
                  (group !== "versionControl" || props.density === "full") &&
                    "border-border/65 [[data-thread-details-unit]:has([data-thread-details-block]>*)~&]:border-t",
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
  readonly block: DetailsBlockDefinition;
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
        tabIndex={isDragging ? 0 : -1}
        aria-label={gt`Move ${{ name: m(props.block.label) }}`}
        className={cn(
          "z-10 flex h-8 w-4 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/80 opacity-0 outline-none transition-opacity hover:bg-accent/70 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/block:opacity-100 active:cursor-grabbing pointer-coarse:hidden",
          // A section's grip centers on its first row, which is 24px tall in compact sections.
          props.inset === "section"
            ? "start-0 top-2 group-has-[[data-thread-details-compact-rows]]/block:h-6"
            : "-start-2 top-0",
          isDragging && "opacity-100",
        )}
      >
        <GripVerticalIcon className="size-3.5" aria-hidden />
      </button>
    </>
  );
});
