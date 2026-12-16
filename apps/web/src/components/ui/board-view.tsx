/**
 * BoardView: columns of cards (a kanban-style board). Cards can be dragged between columns and
 * reordered within one with a pointer or the keyboard (focus a card, Space to lift, arrow keys to
 * move, Space to drop). The board is controlled: it reports each move through `onMove` and the
 * caller applies it to `columns`. Copy comes in through `labels`.
 */
import {
  closestCorners,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "./badge";

export interface BoardColumn<Item> {
  readonly id: string;
  readonly title: ReactNode;
  readonly items: ReadonlyArray<Item>;
}

export interface BoardMove {
  readonly itemId: string;
  readonly fromColumnId: string;
  readonly toColumnId: string;
  readonly toIndex: number;
}

export interface BoardViewLabels {
  /** Shown in a column without cards. */
  readonly emptyColumn?: string;
  /** Screen-reader instructions for lifting a card. */
  readonly dragInstructions?: string;
}

export interface BoardViewProps<Item> {
  readonly columns: ReadonlyArray<BoardColumn<Item>>;
  readonly getItemId: (item: Item) => string;
  readonly renderCard: (item: Item) => ReactNode;
  readonly onMove: (move: BoardMove) => void;
  readonly labels?: BoardViewLabels;
  /** Live-region announcements while dragging; dnd-kit's English defaults apply without it. */
  readonly announcements?: Announcements;
}

type ColumnIds = Record<string, string[]>;

function BoardCard({
  id,
  dragging,
  children,
}: {
  id: string;
  dragging: boolean;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      data-slot="board-card"
      data-dragging={dragging ? "" : undefined}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        "cursor-grab rounded-md border border-border/60 bg-card p-2 text-xs shadow-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        dragging && "opacity-40",
      )}
      {...attributes}
      {...listeners}
    >
      {children}
    </div>
  );
}

function BoardColumnView<Item>({
  column,
  itemIds,
  activeId,
  itemsById,
  getItemId,
  renderCard,
  emptyLabel,
}: {
  column: BoardColumn<Item>;
  itemIds: string[];
  activeId: UniqueIdentifier | null;
  itemsById: Map<string, Item>;
  getItemId: (item: Item) => string;
  renderCard: (item: Item) => ReactNode;
  emptyLabel: string | undefined;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id });
  return (
    <section
      data-slot="board-column"
      data-column-id={column.id}
      className="flex min-h-0 w-64 shrink-0 flex-col gap-2 rounded-lg bg-muted/40 p-2"
    >
      <header className="flex items-center justify-between gap-2 px-1 text-xs font-medium">
        <h3 className="min-w-0 truncate">{column.title}</h3>
        <Badge size="sm" variant="secondary" data-slot="board-column-count">
          {itemIds.length}
        </Badge>
      </header>
      <div
        ref={setNodeRef}
        data-over={isOver ? "" : undefined}
        className="flex min-h-12 flex-1 flex-col gap-1.5 overflow-y-auto"
      >
        <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
          {itemIds.map((id) => {
            const item = itemsById.get(id);
            return item === undefined ? null : (
              <BoardCard key={getItemId(item)} id={id} dragging={activeId === id}>
                {renderCard(item)}
              </BoardCard>
            );
          })}
        </SortableContext>
        {itemIds.length === 0 && emptyLabel ? (
          <p className="px-1 py-2 text-center text-3xs text-muted-foreground">{emptyLabel}</p>
        ) : null}
      </div>
    </section>
  );
}

export function BoardView<Item>({
  columns,
  getItemId,
  renderCard,
  onMove,
  labels,
  announcements,
}: BoardViewProps<Item>) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // While a drag is in progress `draft` holds the live layout; otherwise the props are the truth.
  const [draft, setDraft] = useState<ColumnIds | null>(null);
  const [origin, setOrigin] = useState<{ itemId: string; columnId: string } | null>(null);

  const itemsById = new Map<string, Item>();
  const propIds: ColumnIds = {};
  for (const column of columns) {
    propIds[column.id] = column.items.map((item) => {
      itemsById.set(getItemId(item), item);
      return getItemId(item);
    });
  }
  const layout = draft ?? propIds;
  const activeItem = origin ? itemsById.get(origin.itemId) : undefined;

  const columnOf = (ids: ColumnIds, id: UniqueIdentifier): string | undefined =>
    id in ids ? String(id) : Object.keys(ids).find((key) => ids[key]?.includes(String(id)));

  const onDragStart = ({ active }: DragStartEvent) => {
    const columnId = columnOf(propIds, active.id);
    if (!columnId) return;
    setOrigin({ itemId: String(active.id), columnId });
    setDraft(propIds);
  };

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over || !draft) return;
    const from = columnOf(draft, active.id);
    const to = columnOf(draft, over.id);
    if (!from || !to || from === to) return;
    const target = draft[to] ?? [];
    const overIndex = target.indexOf(String(over.id));
    const insertAt = overIndex < 0 ? target.length : overIndex;
    setDraft({
      ...draft,
      [from]: (draft[from] ?? []).filter((id) => id !== String(active.id)),
      [to]: [...target.slice(0, insertAt), String(active.id), ...target.slice(insertAt)],
    });
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const current = draft;
    const start = origin;
    setDraft(null);
    setOrigin(null);
    if (!current || !start || !over) return;
    const itemId = String(active.id);
    const toColumnId = columnOf(current, itemId);
    if (!toColumnId) return;
    const list = current[toColumnId] ?? [];
    const fromIndex = list.indexOf(itemId);
    const overIndex = list.indexOf(String(over.id));
    const toIndex = overIndex < 0 ? fromIndex : overIndex;
    if (
      toColumnId === start.columnId &&
      toIndex === (propIds[start.columnId] ?? []).indexOf(itemId)
    ) {
      return;
    }
    onMove({ itemId, fromColumnId: start.columnId, toColumnId, toIndex });
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      accessibility={{
        ...(announcements ? { announcements } : {}),
        ...(labels?.dragInstructions
          ? { screenReaderInstructions: { draggable: labels.dragInstructions } }
          : {}),
      }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        setDraft(null);
        setOrigin(null);
      }}
    >
      <div data-slot="board-view" className="flex min-h-0 items-stretch gap-3 overflow-x-auto">
        {columns.map((column) => (
          <BoardColumnView
            key={column.id}
            column={column}
            itemIds={layout[column.id] ?? []}
            activeId={origin?.itemId ?? null}
            itemsById={itemsById}
            getItemId={getItemId}
            renderCard={renderCard}
            emptyLabel={labels?.emptyColumn}
          />
        ))}
      </div>
      <DragOverlay>
        {activeItem === undefined ? null : (
          <div className="cursor-grabbing rounded-md border border-border bg-card p-2 text-xs shadow-lg">
            {renderCard(activeItem)}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
