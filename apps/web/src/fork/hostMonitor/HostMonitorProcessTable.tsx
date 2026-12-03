import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  flattenFocusedProcessTree,
  flattenProcessList,
  formatDuration,
  formatPercent,
  splitCommandDisplay,
  type ProcessNode,
  type ProcessRow,
  type ProcessSortBy,
  type SortDirection,
} from "./hostMonitor.logic";

type ProcessMenuAction = "show-tree" | "copy-pid" | "copy-command";

interface FocusedTarget {
  readonly key: string;
  readonly program: string;
  readonly pid: number;
}

const SORT_COLUMNS: ReadonlyArray<{ readonly value: ProcessSortBy; readonly label: string }> = [
  { value: "name", label: "Process" },
  { value: "pid", label: "PID" },
  { value: "uptime", label: "Uptime" },
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
];

const DESCENDING_ONLY: ReadonlySet<ProcessSortBy> = new Set(["cpu", "memory"]);

/** Deeper rows keep this indent, so a deep tree never pushes into the metric columns on a phone. */
const MAX_INDENT_DEPTH = 6;
const NARROW_MAX_INDENT_DEPTH = 4;
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

interface LongPressState {
  timer: ReturnType<typeof setTimeout> | null;
  pointerId: number | null;
  x: number;
  y: number;
  suppressClick: boolean;
  menuToken: number;
}

const GRID =
  "grid grid-cols-[minmax(0,1fr)_5.25rem_5rem] items-center gap-x-2 sm:gap-x-3 @[38rem]/process-table:grid-cols-[minmax(0,1fr)_4.25rem_4.5rem_5.25rem_5.5rem]";

function defaultDirection(sortBy: ProcessSortBy): SortDirection {
  return sortBy === "name" || sortBy === "pid" ? "asc" : "desc";
}

function cpuTone(cpu: number | null): string {
  if (cpu === null || cpu < 0.05) return "text-muted-foreground";
  if (cpu >= 150) return "text-error font-medium";
  if (cpu >= 75) return "text-warning font-medium";
  return "text-foreground";
}

function memoryTone(rss: number, memoryTotalBytes: number): string {
  if (memoryTotalBytes <= 0) return "text-foreground";
  const percent = (rss / memoryTotalBytes) * 100;
  if (percent >= 40) return "text-error font-medium";
  if (percent >= 20) return "text-warning font-medium";
  return "text-foreground";
}

interface ProcessTableProps {
  readonly forest: ReadonlyArray<ProcessNode>;
  readonly memoryTotalBytes: number;
}

export function HostMonitorProcessTable({ forest, memoryTotalBytes }: ProcessTableProps) {
  const [sortBy, setSortBy] = useState<ProcessSortBy>("cpu");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [searchQuery, setSearchQuery] = useState("");
  const [focused, setFocused] = useState<FocusedTarget | null>(null);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const rowsContainerRef = useRef<HTMLDivElement | null>(null);
  const longPressRef = useRef<LongPressState>({
    timer: null,
    pointerId: null,
    x: 0,
    y: 0,
    suppressClick: false,
    menuToken: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clears touch long-press state on unmount and preserves click suppression across native contextmenu replacements.
  useEffect(() => {
    const state = longPressRef.current;
    const onWindowContextMenuCapture = (event: globalThis.MouseEvent) => {
      if (!state.suppressClick) return;
      const target = event.target;
      if (!(target instanceof Node) || !rowsContainerRef.current?.contains(target)) return;
      const element = target instanceof Element ? target : target.parentElement;
      if (element?.closest('[data-process-row="true"]')) {
        state.menuToken = state.menuToken + 1;
      }
    };
    window.addEventListener("contextmenu", onWindowContextMenuCapture, true);
    return () => {
      window.removeEventListener("contextmenu", onWindowContextMenuCapture, true);
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    };
  }, []);

  const cancelLongPress = () => {
    const state = longPressRef.current;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.pointerId = null;
  };

  const focusedTree =
    focused === null
      ? null
      : flattenFocusedProcessTree(forest, {
          targetKey: focused.key,
          sortBy,
          sortDir,
          collapsedKeys,
        });
  const rows =
    focusedTree === null
      ? flattenProcessList(forest, { sortBy, sortDir, searchQuery })
      : focusedTree.rows;
  const focusedProgram = focusedTree?.target
    ? splitCommandDisplay(focusedTree.target.process.command, focusedTree.target.process.name)
        .program
    : focused?.program;

  const selectSort = (next: ProcessSortBy) => {
    if (DESCENDING_ONLY.has(next)) {
      setSortBy(next);
      setSortDir("desc");
      return;
    }
    if (next === sortBy) {
      setSortDir(sortDir === "asc" ? "desc" : "asc");
      return;
    }
    setSortBy(next);
    setSortDir(defaultDirection(next));
  };

  const toggleCollapsed = (key: string) => {
    const next = new Set(collapsedKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsedKeys(next);
  };

  const openRowMenu = async (
    row: ProcessRow,
    program: string,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const items: Array<ContextMenuItem<ProcessMenuAction>> = [];
    if (focused === null || row.key !== focused.key) {
      items.push({ id: "show-tree", label: "Show process tree" });
    }
    items.push(
      { id: "copy-pid", label: "Copy PID" },
      { id: "copy-command", label: "Copy command" },
    );
    const menuToken = longPressRef.current.menuToken + 1;
    longPressRef.current.menuToken = menuToken;
    const selected = await readLocalApi()?.contextMenu.show(items, position, source);
    if (longPressRef.current.menuToken === menuToken) {
      longPressRef.current.suppressClick = false;
    }
    if (selected === "show-tree") {
      setFocused({ key: row.key, program, pid: row.process.pid });
      setCollapsedKeys(new Set());
      return;
    }
    if (selected === "copy-pid") {
      await writeTextToClipboard(String(row.process.pid)).catch(() => {});
      return;
    }
    if (selected === "copy-command") {
      await writeTextToClipboard(row.process.command.trim() || row.process.name).catch(() => {});
    }
  };

  const handleRowContextMenu = (
    event: MouseEvent<HTMLDivElement>,
    row: ProcessRow,
    program: string,
  ) => {
    event.preventDefault();
    cancelLongPress();
    void openRowMenu(
      row,
      program,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };

  const handleRowPointerDown = (
    event: PointerEvent<HTMLDivElement>,
    row: ProcessRow,
    program: string,
  ) => {
    longPressRef.current.suppressClick = false;
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    cancelLongPress();
    const state = longPressRef.current;
    state.pointerId = event.pointerId;
    state.x = event.clientX;
    state.y = event.clientY;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.pointerId = null;
      state.suppressClick = true;
      void openRowMenu(row, program, { x: state.x, y: state.y }, "mouse");
    }, LONG_PRESS_MS);
  };

  const handleRowPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = longPressRef.current;
    if (state.timer === null || state.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - state.x, event.clientY - state.y) > LONG_PRESS_MOVE_PX) {
      cancelLongPress();
    }
  };

  const consumeSuppressedClick = () => {
    if (!longPressRef.current.suppressClick) return false;
    longPressRef.current.suppressClick = false;
    return true;
  };

  return (
    <section className="@container/process-table flex min-w-0 shrink-0 grow flex-col md:min-h-0 md:flex-1">
      {focused === null ? (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b px-3 py-2.5 sm:px-5">
          <Input
            type="search"
            size="sm"
            className="min-w-0 max-w-64 flex-1"
            placeholder="Filter processes..."
            aria-label="Filter processes..."
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
          />
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {rows.length === 1 ? "1 process" : `${rows.length} processes`}
          </span>
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b px-3 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setFocused(null);
                setCollapsedKeys(new Set());
              }}
            >
              <ArrowLeftIcon aria-hidden className="size-3.5" />
              Back
            </Button>
            <span className="min-w-0 truncate text-sm text-muted-foreground tabular-nums">
              {`Process tree · ${focusedProgram} (PID ${focused.pid})`}
            </span>
          </div>
          {focusedTree !== null && focusedTree.totalCount > 0 ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {`${focusedTree.totalCount} in lineage`}
            </span>
          ) : null}
        </div>
      )}

      <div ref={rowsContainerRef} className="md:min-h-0 md:flex-1 md:overflow-y-auto" role="table">
        <div
          role="row"
          className={cn(
            GRID,
            "sticky top-0 z-10 h-8 border-b bg-background px-3 text-xs text-muted-foreground sm:px-5",
          )}
        >
          {SORT_COLUMNS.map((column) => (
            <button
              key={column.value}
              type="button"
              role="columnheader"
              aria-sort={
                sortBy === column.value ? (sortDir === "asc" ? "ascending" : "descending") : "none"
              }
              onClick={() => selectSort(column.value)}
              className={cn(
                column.value === "pid" || column.value === "uptime"
                  ? "hidden @[38rem]/process-table:flex"
                  : "flex",
                "min-w-0 items-center gap-1 font-medium hover:text-foreground",
                column.value === "name" ? "justify-start" : "justify-end",
                sortBy === column.value && "text-foreground",
              )}
            >
              <span className="truncate">{column.label}</span>
              {sortBy === column.value ? (
                sortDir === "asc" ? (
                  <ArrowUpIcon aria-hidden className="size-3 shrink-0" />
                ) : (
                  <ArrowDownIcon aria-hidden className="size-3 shrink-0" />
                )
              ) : null}
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="px-3 py-9 text-center text-sm text-muted-foreground sm:px-5">
            {focused === null ? "No matching processes." : "This process is no longer running."}
          </p>
        ) : (
          rows.map((row) => (
            <ProcessTableRow
              key={row.key}
              row={row}
              inTree={focused !== null}
              memoryTotalBytes={memoryTotalBytes}
              onToggleCollapsed={() => {
                if (consumeSuppressedClick()) return;
                toggleCollapsed(row.key);
              }}
              onContextMenu={handleRowContextMenu}
              onPointerDown={handleRowPointerDown}
              onPointerMove={handleRowPointerMove}
              onPointerEnd={cancelLongPress}
            />
          ))
        )}
      </div>
    </section>
  );
}

function ProcessTableRow({
  row,
  inTree,
  memoryTotalBytes,
  onToggleCollapsed,
  onContextMenu,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
}: {
  row: ProcessRow;
  inTree: boolean;
  memoryTotalBytes: number;
  onToggleCollapsed: () => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>, row: ProcessRow, program: string) => void;
  onPointerDown: (event: PointerEvent<HTMLDivElement>, row: ProcessRow, program: string) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerEnd: () => void;
}) {
  const { process, metrics } = row;
  const { program, args } = splitCommandDisplay(process.command, process.name);
  const expandable = inTree && row.hasChildren;
  return (
    <div
      role="row"
      data-process-row="true"
      aria-expanded={expandable ? row.expanded : undefined}
      tabIndex={0}
      onClick={expandable ? onToggleCollapsed : undefined}
      onKeyDown={(event) => {
        openContextMenuFromKeyboard(event);
        if (expandable && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onToggleCollapsed();
        }
      }}
      onContextMenu={(event) => onContextMenu(event, row, program)}
      onPointerDown={(event) => onPointerDown(event, row, program)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      className={cn(
        GRID,
        "min-h-8.5 border-b px-3 text-sm outline-none transition-colors duration-100 last:border-b-0 hover:bg-accent/40 focus-visible:bg-accent/50 sm:px-5",
        expandable && "cursor-pointer",
        row.isTarget && "bg-muted/50",
      )}
    >
      <div
        role="cell"
        className="flex min-w-0 items-center gap-1 self-stretch overflow-hidden sm:gap-1.5"
      >
        {inTree && row.depth > 0 ? (
          <span aria-hidden className="flex shrink-0 self-stretch">
            {Array.from({ length: Math.min(row.depth, MAX_INDENT_DEPTH) }, (_, level) => (
              <span
                key={level}
                className={cn(
                  "w-1.5 shrink-0 self-stretch border-s border-border/60 @[38rem]/process-table:w-3.5",
                  level >= NARROW_MAX_INDENT_DEPTH && "hidden @[38rem]/process-table:block",
                )}
              />
            ))}
          </span>
        ) : null}
        {inTree ? (
          row.hasChildren ? (
            <span
              aria-hidden
              className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground sm:size-4"
            >
              {row.expanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
            </span>
          ) : (
            <span aria-hidden className="size-3.5 shrink-0 sm:size-4" />
          )
        ) : null}
        <span
          className={cn(
            "min-w-0 truncate font-medium text-foreground",
            args !== "" && "max-w-44 sm:max-w-56",
          )}
        >
          {program}
        </span>
        {row.rolledUpCount > 0 ? (
          <span className="shrink-0 rounded bg-foreground/8 px-1 py-px text-2xs font-medium text-muted-foreground tabular-nums sm:px-1.5">
            {`+${row.rolledUpCount}`}
          </span>
        ) : null}
        {args !== "" ? (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {args}
          </span>
        ) : null}
      </div>
      <div
        role="cell"
        className="hidden text-end text-muted-foreground tabular-nums @[38rem]/process-table:block"
      >
        {process.pid}
      </div>
      <div
        role="cell"
        className="hidden text-end text-muted-foreground tabular-nums @[38rem]/process-table:block"
      >
        {formatDuration(process.uptimeSeconds)}
      </div>
      <div role="cell" className={cn("truncate text-end tabular-nums", cpuTone(metrics.cpu))}>
        {formatPercent(metrics.cpu, 1)}
      </div>
      <div
        role="cell"
        className={cn("truncate text-end tabular-nums", memoryTone(metrics.rss, memoryTotalBytes))}
      >
        {formatBytes(metrics.rss)}
      </div>
    </div>
  );
}
