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
import { ChevronDownIcon, ChevronRightIcon, GripVerticalIcon } from "lucide-react";
import { memo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "../ui/portal-container";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "./threadDetailsPanelStyles";
import {
  moveThreadDetailsBlock,
  resolveThreadDetailsCardRuns,
  resolveThreadDetailsCollapsedGroups,
  resolveThreadDetailsGroupCounts,
  resolveThreadDetailsVisibility,
  setThreadDetailsCollapsedGroup,
  THREAD_DETAILS_BLOCKS,
  THREAD_DETAILS_GROUPS,
  type ThreadDetailsBlockId,
  type ThreadDetailsGroupId,
} from "./threadDetailsItems";

type Block = (typeof THREAD_DETAILS_BLOCKS)[number];

const GROUP_BY_ID = new Map(THREAD_DETAILS_GROUPS.map((group) => [group.id, group]));
const GROUP_ORDER = new Map(THREAD_DETAILS_GROUPS.map((group, index) => [group.id, index]));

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
  readonly summaries: Record<ThreadDetailsGroupId, ReactNode>;
  readonly order: ReadonlyArray<ThreadDetailsBlockId>;
  readonly blocks: Readonly<Record<ThreadDetailsBlockId, ReactNode>>;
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
  const collapsedByGroup = useClientSettings(resolveThreadDetailsCollapsedGroups);
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
  const groupCounts = resolveThreadDetailsGroupCounts(visibility);
  const shown = props.order
    .filter((id) => props.blocks[id] !== null)
    .map((id) => THREAD_DETAILS_BLOCKS.find((block) => block.id === id)!);
  // Blocks render in saved order as consecutive card-group runs, so a block dragged across
  // groups lands at its drop destination under that group's header. Collapsed groups stay
  // mounted but hidden, so the drag layer's zero-size skip keeps them out of the way.
  const runs = resolveThreadDetailsCardRuns(shown.map((block) => block.id)).map((run) => ({
    group: GROUP_BY_ID.get(run.groupId)!,
    blocks: run.blockIds.map((id) => shown.find((block) => block.id === id)!),
  }));
  // Keep a header-only run when a group has visible items even if their blocks render nothing,
  // so its collapse control stays reachable and the expanded state can be undone in place.
  for (const group of THREAD_DETAILS_GROUPS) {
    if (runs.some((run) => run.group.id === group.id) || groupCounts[group.id].on === 0) continue;
    const at = runs.findIndex((run) => GROUP_ORDER.get(run.group.id)! > GROUP_ORDER.get(group.id)!);
    runs.splice(at === -1 ? runs.length : at, 0, { group, blocks: [] });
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
        <div ref={listRef} className="block pb-1.5">
          {runs.map((entry, index) => {
            const { group, blocks } = entry;
            // A group split by a cross-group drag renders one header per run; later runs suffix theirs.
            const occurrence = runs
              .slice(0, index)
              .filter((other) => other.group.id === group.id).length;
            const collapsed = collapsedByGroup[group.id];
            const rows = blocks.map((block, blockIndex) => (
              // Plain DOM around the block: a wrapper component would re-render with every card render,
              // since the block's content is a new element each time. Only the grip uses the drag state.
              <div
                key={block.id}
                data-thread-details-block-id={block.id}
                className="group/block relative has-[>div:last-child:empty]:hidden has-[>button[data-dragging]]:opacity-40"
              >
                <BlockGrip
                  block={block}
                  inset={blockIndex === 0 ? "section" : "row"}
                  disabled={hiddenWhileDragging.has(block.id)}
                />
                <div data-thread-details-block>{props.blocks[block.id]}</div>
              </div>
            ));
            return (
              <div
                key={`${group.id}-${occurrence}`}
                data-thread-details-unit
                // A divider follows only a run that shows; the inner section hides itself when
                // its blocks render nothing, while this header stays reachable (see runs above).
                className={cn(index > 0 && "border-t border-border/65")}
              >
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() =>
                    updateClientSettings({
                      threadDetailsCollapsedGroups: setThreadDetailsCollapsedGroup(
                        getClientSettings(),
                        group.id,
                        !collapsed,
                      ),
                    })
                  }
                  className="flex min-h-14.5 w-full items-center gap-3 px-4 py-2 text-left hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.065] text-foreground/85">
                    <group.Icon className="size-4" aria-hidden />
                  </span>
                  <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 text-xs text-muted-foreground">
                    <span className="truncate text-sm font-semibold leading-5 text-foreground">
                      {m(group.label)}
                    </span>
                    {collapsed && props.summaries[group.id]}
                  </span>
                  {collapsed ? (
                    <ChevronRightIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  ) : (
                    <ChevronDownIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  )}
                </button>
                <div hidden={collapsed}>
                  <ThreadDetailsSection
                    headingId={
                      occurrence === 0
                        ? `thread-details-${group.id}-group-heading`
                        : `thread-details-${group.id}-${occurrence + 1}-group-heading`
                    }
                    title={m(group.label)}
                    showHeading={false}
                    separated={false}
                  >
                    <div className="group/details-items flex flex-col">
                      {rows}
                      <span className="ps-3 pb-1 text-xs text-muted-foreground group-has-[[data-thread-details-block]>*]/details-items:hidden">
                        {gt`Unavailable`}
                      </span>
                    </div>
                  </ThreadDetailsSection>
                </div>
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
          "z-10 flex h-8 w-2.5 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/70 opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/block:opacity-100 active:cursor-grabbing pointer-coarse:hidden",
          // A section's grip centers on its first row, which is 24px tall in compact sections.
          props.inset === "section"
            ? "start-0 top-2 group-has-[[data-thread-details-compact-rows]]/block:h-6"
            : "-start-2 top-0",
          isDragging && "opacity-100",
        )}
      >
        <GripVerticalIcon className="size-3" aria-hidden />
      </button>
    </>
  );
});
