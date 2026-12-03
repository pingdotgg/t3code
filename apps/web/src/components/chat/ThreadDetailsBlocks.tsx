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

import { updateClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import type { ThreadDetailsCutUnit } from "./threadDetailsCardLayout";
import { THREAD_DETAILS_COMPOSER_CLASS_NAME } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "./threadDetailsPanelStyles";
import {
  moveThreadDetailsBlock,
  THREAD_DETAILS_BLOCKS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";

type Block = (typeof THREAD_DETAILS_BLOCKS)[number];

// Rows share the tray's composer surface, meters sit under them in the tray, and cards stand alone.
const BLOCK_SURFACES: Record<ThreadDetailsBlockId, "row" | "meter" | "card"> = {
  environment: "row",
  openIn: "row",
  branch: "row",
  git: "row",
  repositories: "row",
  scripts: "row",
  usage: "meter",
  context: "meter",
  machineLoad: "meter",
  servers: "card",
  automations: "card",
  relationships: "card",
  tasks: "card",
};

// The section a squeezed card drops each block with. Rows without one, and the branch row itself,
// are never cut; the branch block marks its pull request rows itself.
const BLOCK_CUT_UNITS: Partial<Record<ThreadDetailsBlockId, ThreadDetailsCutUnit>> = {
  scripts: "scripts",
  repositories: "repositories",
  usage: "usage",
  context: "usage",
  machineLoad: "usage",
};
const NO_CUT: ReadonlySet<string> = new Set();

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
  readonly density?: "full" | "compact" | "essential";
  /** Sections a squeezed card hides; each block carries its own, wherever the user moved it. */
  readonly cut?: ReadonlySet<string>;
  /** The row that shows or hides cut sections, last in the first workspace tray. */
  readonly reveal?: ReactNode;
}) {
  const cut = props.cut ?? NO_CUT;
  const gt = useGT();
  const m = useMessages();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const listRef = useRef<HTMLDivElement>(null);
  // dnd-kit reports the picked-up block over its own place first; only a return there is news.
  const leftPlace = useRef(false);
  const [hiddenWhileDragging, setHiddenWhileDragging] = useState<ReadonlySet<string>>(new Set());
  const [dragged, setDragged] = useState<Block | null>(null);
  const shown = props.order
    .filter((id) => props.blocks[id] !== null)
    .map((id) => THREAD_DETAILS_BLOCKS.find((block) => block.id === id)!);
  // Rows and meters next to each other share a workspace tray; each card is its own run.
  const runs: Block[][] = [];
  for (const block of shown) {
    const last = runs.at(-1);
    const card = BLOCK_SURFACES[block.id] === "card";
    if (last && !card && BLOCK_SURFACES[last[0]!.id] !== "card") last.push(block);
    else runs.push([block]);
  }
  const hasTray = runs.some((run) => BLOCK_SURFACES[run[0]!.id] !== "card");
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
                ? leftPlace.current
                  ? gt`${{ item: blockName(active.id) }} is back in its place.`
                  : undefined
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
        leftPlace.current = false;
        syncHiddenBlocks();
        setDragged(THREAD_DETAILS_BLOCKS.find((block) => block.id === event.active.id) ?? null);
      }}
      onDragMove={syncHiddenBlocks}
      onDragOver={({ active, over }) => {
        if (over !== null && over.id !== active.id) leftPlace.current = true;
      }}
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
            const blockElement = (block: Block) => {
              // A part of meters is cut as one, so only rows carry their unit here; cards carry
              // their own.
              const ownUnit =
                BLOCK_SURFACES[block.id] === "meter" ? undefined : BLOCK_CUT_UNITS[block.id];
              return (
                // Plain DOM around the block: a wrapper component would re-render with every card render,
                // since the block's content is a new element each time. Only the grip uses the drag state.
                <div
                  key={block.id}
                  data-thread-details-block-id={block.id}
                  data-thread-details-unit={ownUnit}
                  // Without a tray there is no reveal row, so no card may be cut.
                  data-thread-details-no-cut={
                    (BLOCK_SURFACES[block.id] === "card" && !hasTray) || undefined
                  }
                  hidden={ownUnit !== undefined && cut.has(ownUnit)}
                  className={cn(
                    "group/block relative has-[>div:last-child:empty]:hidden has-[>span>button[data-dragging]]:opacity-40",
                    // A block whose cards are all cut goes with them, stack gap and all.
                    BLOCK_SURFACES[block.id] === "card" &&
                      "has-[>[data-thread-details-block]>[hidden]]:not-has-[>[data-thread-details-block]>:not([hidden])]:hidden",
                    // Meters after a meter that shows sit under a hairline.
                    BLOCK_SURFACES[block.id] === "meter" &&
                      "border-divider [[data-thread-details-block-id]:has(>[data-thread-details-block]:not(:empty))~&]:border-t [[data-thread-details-block-id]:has(>[data-thread-details-block]:not(:empty))~&]:pt-1.5",
                  )}
                >
                  <BlockGrip
                    block={block}
                    inset={BLOCK_SURFACES[block.id] === "card" ? "section" : "row"}
                    disabled={hiddenWhileDragging.has(block.id)}
                  />
                  <div data-thread-details-block>{props.blocks[block.id]}</div>
                </div>
              );
            };
            if (BLOCK_SURFACES[run[0]!.id] === "card") return blockElement(run[0]!);
            const parts: Block[][] = [];
            for (const block of run) {
              const last = parts.at(-1);
              if (last && BLOCK_SURFACES[last[0]!.id] === BLOCK_SURFACES[block.id])
                last.push(block);
              else parts.push([block]);
            }
            const trays = runs
              .slice(0, index)
              .filter((other) => BLOCK_SURFACES[other[0]!.id] !== "card");
            return (
              <section
                // Stable while blocks move within a tray, so the tray keeps its children's state.
                key={`tray-${trays.length}`}
                aria-label={gt`Workspace`}
                data-thread-details-card
                className="surface-tray rounded-pane p-1 not-has-[[data-thread-details-block]:not(:empty)]:hidden"
              >
                {parts.map((part, partIndex) =>
                  BLOCK_SURFACES[part[0]!.id] === "row" ? (
                    <div
                      key={`rows-${parts.slice(0, partIndex).filter((other) => BLOCK_SURFACES[other[0]!.id] === "row").length}`}
                      className={cn(
                        THREAD_DETAILS_COMPOSER_CLASS_NAME,
                        "not-has-[[data-thread-details-block]:not(:empty)]:hidden",
                      )}
                    >
                      {part.map(blockElement)}
                    </div>
                  ) : (
                    <div
                      key={`meters-${parts.slice(0, partIndex).filter((other) => BLOCK_SURFACES[other[0]!.id] === "meter").length}`}
                      className="flex flex-col gap-1.5 px-0.5 pt-1.5 pb-0.5 not-has-[[data-thread-details-block]:not(:empty)]:hidden"
                      data-thread-details-unit="usage"
                      hidden={cut.has("usage")}
                    >
                      {part.map(blockElement)}
                    </div>
                  ),
                )}
                {trays.length === 0 ? props.reveal : null}
              </section>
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
                "flex w-fit items-center surface-popover",
              )}
            >
              <GripVerticalIcon className="size-3 text-dim-foreground" aria-hidden />
              {m(dragged.label)}
            </div>
          ) : null}
        </DragOverlay>,
        document.body,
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
      <span
        // Inline: the grip must stay out of flow even without styles, or it skews the card's measured height.
        style={{ position: "absolute" }}
        className={cn(
          "z-10 flex h-7 items-center opacity-0 group-hover/block:opacity-100 has-focus-visible:opacity-100 pointer-coarse:hidden",
          // Inside the card and clear of the row's icon, the focus ring included, centred on the first row:
          // a card's heading, or wherever a row block's content starts (meters pad below a hairline).
          props.inset === "section" ? "start-0.75 top-1.25" : "-start-1",
          isDragging && "opacity-100",
        )}
      >
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          ref={(node) => {
            setActivatorNodeRef(node);
            // The block moves as a whole, so the sortable node is the block around the grip.
            setNodeRef(node?.parentElement?.parentElement ?? null);
          }}
          data-dragging={isDragging || undefined}
          {...attributes}
          {...listeners}
          aria-label={gt`Move ${{ name: m(props.block.label) }}`}
          // Sized to the dots with even room, so the focus ring encloses them.
          className="h-3.75 w-2.75 cursor-grab touch-none active:cursor-grabbing"
        >
          <GripVerticalIcon aria-hidden className="size-3" />
        </Button>
      </span>
    </>
  );
});
