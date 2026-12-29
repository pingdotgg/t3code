/**
 * DataGrid: a virtualized, read-mostly grid. Up and Down move between rows, Left and Right between
 * the active row's cells. A cut-off cell shows its full text on hover and when the keyboard reaches
 * it. All visible copy comes in through the `labels` prop.
 */
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { ArrowDownIcon, ArrowUpIcon, ChevronsUpDownIcon, Columns3Icon } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "./button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "./menu";
import { Tooltip, TooltipPopup } from "./tooltip";

export type DataGridDensity = "compact" | "default" | "comfortable";
export type DataGridSortDirection = "asc" | "desc";
export interface DataGridSort {
  readonly columnId: string;
  readonly direction: DataGridSortDirection;
}
export type DataGridSortValue = string | number | boolean | Date | null | undefined;

export interface DataGridColumn<Row> {
  readonly id: string;
  readonly header: ReactNode;
  readonly cell: (row: Row) => ReactNode;
  /** A column with a sort value can be sorted by clicking its header. */
  readonly sortValue?: (row: Row) => DataGridSortValue;
  /** Fixed width in px. Without it the column shares the remaining space. */
  readonly width?: number;
  readonly minWidth?: number;
  readonly align?: "start" | "center" | "end";
  /** Defaults to true. A non-hideable column is not listed in the column chooser. */
  readonly hideable?: boolean;
}

export interface DataGridLabels {
  /** Label of the column chooser button. */
  readonly columns: string;
  /** Accessible name of the grid. */
  readonly grid?: string;
}

export const DATA_GRID_ROW_HEIGHT: Record<DataGridDensity, number> = {
  compact: 28,
  default: 36,
  comfortable: 44,
};

const DEFAULT_COLUMN_WIDTH = 120;
const HEADER_HEIGHT = 32;

export interface DataGridProps<Row> {
  readonly rows: ReadonlyArray<Row>;
  readonly columns: ReadonlyArray<DataGridColumn<Row>>;
  readonly getRowId: (row: Row) => string;
  readonly labels: DataGridLabels;
  readonly density?: DataGridDensity | undefined;
  readonly sort?: DataGridSort | null;
  readonly defaultSort?: DataGridSort | null;
  readonly onSortChange?: (sort: DataGridSort | null) => void;
  readonly visibleColumnIds?: ReadonlyArray<string>;
  readonly defaultVisibleColumnIds?: ReadonlyArray<string>;
  readonly onVisibleColumnIdsChange?: (ids: ReadonlyArray<string>) => void;
  readonly onRowClick?: (row: Row) => void;
  readonly selectedRowId?: string | null;
  /** Rendered in place of the rows when there are none. */
  readonly empty?: ReactNode;
  /** Extra controls rendered next to the column chooser. */
  readonly toolbar?: ReactNode;
  readonly className?: string;
}

/** A value that is controlled when `value` is given and local state otherwise. */
function useControllable<T>(
  value: T | undefined,
  defaultValue: T,
  onChange: ((next: T) => void) | undefined,
): [T, (next: T) => void] {
  const [local, setLocal] = useState(defaultValue);
  const current = value === undefined ? local : value;
  return [
    current,
    (next) => {
      if (value === undefined) setLocal(next);
      onChange?.(next);
    },
  ];
}

function compareValues(a: DataGridSortValue, b: DataGridSortValue): number {
  const left = a instanceof Date ? a.getTime() : a;
  const right = b instanceof Date ? b.getTime() : b;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right), undefined, { numeric: true });
}

export function sortRows<Row>(
  rows: ReadonlyArray<Row>,
  columns: ReadonlyArray<DataGridColumn<Row>>,
  sort: DataGridSort | null,
): ReadonlyArray<Row> {
  const sortValue = sort ? columns.find((column) => column.id === sort.columnId)?.sortValue : null;
  if (!sort || !sortValue) return rows;
  const factor = sort.direction === "asc" ? 1 : -1;
  return rows.toSorted((a, b) => {
    const left = sortValue(a);
    const right = sortValue(b);
    // Empty values always sort last, whichever the direction.
    const leftEmpty = left === null || left === undefined;
    const rightEmpty = right === null || right === undefined;
    if (leftEmpty || rightEmpty) return Number(leftEmpty) - Number(rightEmpty);
    return compareValues(left, right) * factor;
  });
}

/** The cell's whole text when part of it is cut off, else null. */
function cutOffText(cell: HTMLElement): string | null {
  const cut = [cell, ...cell.querySelectorAll<HTMLElement>("*")].some(
    (element) =>
      element.scrollWidth > element.clientWidth &&
      getComputedStyle(element).overflowX !== "visible",
  );
  return cut ? cell.textContent.trim() || null : null;
}

function nextSort(current: DataGridSort | null, columnId: string): DataGridSort | null {
  if (current?.columnId !== columnId) return { columnId, direction: "asc" };
  return current.direction === "asc" ? { columnId, direction: "desc" } : null;
}

const alignClassName = {
  start: "justify-start text-start",
  center: "justify-center text-center",
  end: "justify-end text-end",
} as const;

function cellStyle<Row>(column: DataGridColumn<Row>) {
  return column.width === undefined
    ? { flex: "1 1 0", minWidth: column.minWidth ?? DEFAULT_COLUMN_WIDTH }
    : { flex: "0 0 auto", width: column.width, minWidth: column.minWidth };
}

export function DataGrid<Row>({
  rows,
  columns,
  getRowId,
  labels,
  density = "default",
  sort: sortProp,
  defaultSort = null,
  onSortChange,
  visibleColumnIds: visibleProp,
  defaultVisibleColumnIds,
  onVisibleColumnIdsChange,
  onRowClick,
  selectedRowId,
  empty,
  toolbar,
  className,
}: DataGridProps<Row>) {
  const idPrefix = useId();
  const listRef = useRef<LegendListRef | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [activeColumn, setActiveColumn] = useState(-1);
  const [fullText, setFullText] = useState<{
    readonly cell: HTMLElement;
    readonly text: string;
  } | null>(null);
  const [sort, setSort] = useControllable<DataGridSort | null>(sortProp, defaultSort, onSortChange);
  const [visibleIds, setVisibleIds] = useControllable<ReadonlyArray<string>>(
    visibleProp,
    defaultVisibleColumnIds ?? columns.map((column) => column.id),
    onVisibleColumnIdsChange,
  );

  const visibleColumns = columns.filter(
    (column) => column.hideable === false || visibleIds.includes(column.id),
  );
  const hideableColumns = columns.filter((column) => column.hideable !== false);
  const sortedRows = sortRows(rows, columns, sort);
  const rowHeight = DATA_GRID_ROW_HEIGHT[density];
  const minWidth = visibleColumns.reduce(
    (total, column) => total + (column.width ?? column.minWidth ?? DEFAULT_COLUMN_WIDTH),
    0,
  );
  const rowDomId = (rowId: string) => `${idPrefix}-row-${rowId}`;
  const cellDomId = (rowId: string, columnId: string) => `${rowDomId(rowId)}-${columnId}`;
  const activeRow = sortedRows[activeIndex];
  const activeCellColumn = visibleColumns[activeColumn];

  const showFullText = (cell: HTMLElement | null) => {
    const text = cell ? cutOffText(cell) : null;
    setFullText(cell && text ? { cell, text } : null);
  };

  const moveActive = (index: number, columnIndex = activeColumn) => {
    const clamped = Math.max(0, Math.min(sortedRows.length - 1, index));
    const column = visibleColumns[columnIndex];
    const row = sortedRows[clamped];
    setActiveIndex(clamped);
    setActiveColumn(columnIndex);
    setFullText(null);
    void listRef.current?.scrollIndexIntoView?.({ index: clamped, animated: false });
    if (!column || !row) return;
    // The list mounts a row it just scrolled to on the next frame.
    requestAnimationFrame(() => {
      const cell = document.getElementById(cellDomId(getRowId(row), column.id));
      cell?.scrollIntoView({ block: "nearest", inline: "nearest" });
      showFullText(cell);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (sortedRows.length === 0 || event.target !== event.currentTarget) return;
    switch (event.key) {
      case "ArrowDown":
        moveActive(activeIndex + 1);
        break;
      case "ArrowUp":
        moveActive(activeIndex < 0 ? 0 : activeIndex - 1);
        break;
      case "ArrowRight":
        moveActive(activeIndex, Math.min(visibleColumns.length - 1, activeColumn + 1));
        break;
      case "ArrowLeft":
        moveActive(activeIndex, Math.max(-1, activeColumn - 1));
        break;
      case "Escape":
        if (fullText === null) return;
        setFullText(null);
        break;
      case "Home":
        moveActive(0);
        break;
      case "End":
        moveActive(sortedRows.length - 1);
        break;
      case "Enter":
        if (!activeRow) return;
        onRowClick?.(activeRow);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const toggleColumn = (columnId: string, checked: boolean) => {
    const next = checked ? [...visibleIds, columnId] : visibleIds.filter((id) => id !== columnId);
    setVisibleIds(columns.map((column) => column.id).filter((id) => next.includes(id)));
  };

  return (
    <div
      data-slot="data-grid"
      data-density={density}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-1.5", className)}
    >
      <div data-slot="data-grid-toolbar" className="flex shrink-0 items-center justify-end gap-1">
        {toolbar}
        {hideableColumns.length > 0 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button variant="outline" size="compact">
                  <Columns3Icon aria-hidden />
                  {labels.columns}
                </Button>
              }
            />
            <MenuPopup align="end">
              {hideableColumns.map((column) => (
                <MenuCheckboxItem
                  key={column.id}
                  checked={visibleIds.includes(column.id)}
                  onCheckedChange={(checked) => toggleColumn(column.id, checked)}
                >
                  {column.header}
                </MenuCheckboxItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 overflow-x-auto rounded-md border border-border/60">
        <div
          role="grid"
          tabIndex={0}
          aria-label={labels.grid}
          aria-rowcount={sortedRows.length + 1}
          aria-colcount={visibleColumns.length}
          aria-activedescendant={
            activeRow
              ? activeCellColumn
                ? cellDomId(getRowId(activeRow), activeCellColumn.id)
                : rowDomId(getRowId(activeRow))
              : undefined
          }
          onKeyDown={onKeyDown}
          onBlur={() => setFullText(null)}
          onPointerOver={(event) => {
            const target = event.target instanceof Element ? event.target : null;
            showFullText(target?.closest<HTMLElement>('[role="gridcell"]') ?? null);
          }}
          onPointerLeave={() => setFullText(null)}
          onWheel={() => setFullText(null)}
          style={{ minWidth }}
          className="flex min-h-0 w-full flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <div
            role="row"
            aria-rowindex={1}
            data-slot="data-grid-header"
            style={{ height: HEADER_HEIGHT }}
            className="sticky top-0 z-10 flex shrink-0 items-stretch border-b border-border/60 bg-muted text-2xs font-medium text-muted-foreground"
          >
            {visibleColumns.map((column, columnIndex) => {
              const sorted = sort?.columnId === column.id ? sort.direction : null;
              return (
                <div
                  key={column.id}
                  role="columnheader"
                  aria-colindex={columnIndex + 1}
                  aria-sort={
                    sorted === null ? undefined : sorted === "asc" ? "ascending" : "descending"
                  }
                  style={cellStyle(column)}
                  className="flex min-w-0 items-center"
                >
                  {column.sortValue ? (
                    <button
                      type="button"
                      data-slot="data-grid-sort"
                      onClick={() => setSort(nextSort(sort, column.id))}
                      className={cn(
                        "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 px-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                        alignClassName[column.align ?? "start"],
                      )}
                    >
                      <span className="truncate">{column.header}</span>
                      {sorted === "asc" ? (
                        <ArrowUpIcon aria-hidden className="size-3 shrink-0" />
                      ) : sorted === "desc" ? (
                        <ArrowDownIcon aria-hidden className="size-3 shrink-0" />
                      ) : (
                        <ChevronsUpDownIcon aria-hidden className="size-3 shrink-0 opacity-50" />
                      )}
                    </button>
                  ) : (
                    <span
                      className={cn(
                        "flex min-w-0 flex-1 items-center px-2",
                        alignClassName[column.align ?? "start"],
                      )}
                    >
                      <span className="truncate">{column.header}</span>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {sortedRows.length === 0 ? (
            <div data-slot="data-grid-empty" className="flex min-h-0 flex-1">
              {empty}
            </div>
          ) : (
            <LegendList<Row>
              ref={listRef}
              data={sortedRows as Row[]}
              keyExtractor={getRowId}
              estimatedItemSize={rowHeight}
              extraData={`${density}|${activeIndex}|${activeColumn}|${selectedRowId ?? ""}|${visibleColumns.map((column) => column.id).join(",")}`}
              recycleItems={false}
              className="min-h-0 flex-1"
              renderItem={({ item, index }) => {
                const rowId = getRowId(item);
                const selected = selectedRowId === rowId;
                return (
                  <div
                    id={rowDomId(rowId)}
                    role="row"
                    aria-rowindex={index + 2}
                    aria-selected={selectedRowId === undefined ? undefined : selected}
                    data-slot="data-grid-row"
                    data-active={index === activeIndex ? "" : undefined}
                    data-selected={selected ? "" : undefined}
                    style={{ height: rowHeight }}
                    onClick={() => {
                      setActiveIndex(index);
                      setActiveColumn(-1);
                      onRowClick?.(item);
                    }}
                    className={cn(
                      "flex items-stretch border-b border-border/40 text-xs hover:bg-muted/50",
                      onRowClick && "cursor-pointer",
                      selected && "bg-accent text-accent-foreground",
                      index === activeIndex && "ring-1 ring-inset ring-ring/70",
                    )}
                  >
                    {visibleColumns.map((column, columnIndex) => {
                      const content = column.cell(item);
                      return (
                        <div
                          key={column.id}
                          id={cellDomId(rowId, column.id)}
                          role="gridcell"
                          aria-colindex={columnIndex + 1}
                          style={cellStyle(column)}
                          className={cn(
                            "flex min-w-0 items-center truncate px-2",
                            alignClassName[column.align ?? "start"],
                            index === activeIndex &&
                              columnIndex === activeColumn &&
                              "ring-2 ring-inset ring-ring/70",
                          )}
                        >
                          {typeof content === "string" ? (
                            // A flex cell draws no ellipsis for bare text of its own.
                            <span dir="auto" className="min-w-0 truncate">
                              {content}
                            </span>
                          ) : (
                            content
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              }}
            />
          )}
        </div>
      </div>
      <Tooltip open={fullText !== null}>
        <TooltipPopup anchor={fullText?.cell} align="start" instantPosition>
          {fullText?.text}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}
