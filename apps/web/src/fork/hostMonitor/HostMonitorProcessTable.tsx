import type { HostMonitorProcess } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  collectCollapsibleKeys,
  flattenVisibleProcesses,
  formatDuration,
  formatPercent,
  type ProcessNode,
  type ProcessRow,
  type ProcessSortBy,
  type ProcessViewMode,
  type SortDirection,
} from "./hostMonitor.logic";

const SORT_COLUMNS: ReadonlyArray<{ readonly value: ProcessSortBy; readonly label: string }> = [
  { value: "name", label: "Process" },
  { value: "pid", label: "PID" },
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
];

/** Deeper rows keep this indent, so a deep tree never pushes into the metric columns on a phone. */
const MAX_INDENT_DEPTH = 6;

const GRID =
  "grid grid-cols-[minmax(0,1fr)_4rem_5rem] items-center gap-x-3 sm:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem_5.5rem]";

function defaultDirection(sortBy: ProcessSortBy): SortDirection {
  return sortBy === "name" || sortBy === "pid" ? "asc" : "desc";
}

interface ProcessTableProps {
  readonly forest: ReadonlyArray<ProcessNode>;
  readonly memoryTotalBytes: number;
}

export function HostMonitorProcessTable({ forest, memoryTotalBytes }: ProcessTableProps) {
  const [viewMode, setViewMode] = useState<ProcessViewMode>("tree");
  const [sortBy, setSortBy] = useState<ProcessSortBy>("cpu");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);

  const rows = flattenVisibleProcesses(forest, {
    viewMode,
    sortBy,
    sortDir,
    collapsedKeys,
    searchQuery,
  });

  const selectSort = (next: ProcessSortBy) => {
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

  // A filter shows matches with their ancestors whatever is collapsed, so collapse edits wait.
  const collapseLocked = searchQuery.trim().length > 0;
  const sortLabel = SORT_COLUMNS.find((column) => column.value === sortBy)?.label;

  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          size="sm"
          className="min-w-0 flex-1 basis-40 sm:flex-none sm:basis-64"
          placeholder="Filter processes..."
          aria-label="Filter processes..."
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.currentTarget.value)}
        />
        <div className="sm:hidden">
          <Select
            value={sortBy}
            onValueChange={(value) => {
              const column = SORT_COLUMNS.find((entry) => entry.value === value);
              if (column) selectSort(column.value);
            }}
          >
            <SelectTrigger
              aria-label={sortLabel}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{sortLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {SORT_COLUMNS.map((column) => (
                <SelectItem key={column.value} value={column.value}>
                  {column.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="flex items-center gap-2 max-sm:basis-full">
          <ToggleGroup
            value={[viewMode]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "tree" || value === "list") setViewMode(value);
            }}
          >
            <Toggle value="tree">Tree</Toggle>
            <Toggle value="list">List</Toggle>
          </ToggleGroup>
          {viewMode === "tree" ? (
            <div className="flex items-center gap-1">
              <Button
                size="xs"
                variant="ghost"
                disabled={collapseLocked}
                onClick={() => setCollapsedKeys(collectCollapsibleKeys(forest))}
              >
                Collapse all
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={collapseLocked}
                onClick={() => setCollapsedKeys(new Set())}
              >
                Expand all
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="overflow-clip rounded-xl border" role="table">
        <div
          role="row"
          className={cn(
            GRID,
            "sticky top-0 z-10 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground",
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
                "min-w-0 truncate font-medium hover:text-foreground",
                column.value === "name" ? "text-start" : "text-end",
                column.value === "pid" && "max-sm:hidden",
                sortBy === column.value && "text-foreground",
              )}
            >
              {column.label}
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            No matching processes.
          </p>
        ) : (
          rows.map((row) => (
            <ProcessTableRow
              key={row.key}
              row={row}
              viewMode={viewMode}
              collapseLocked={collapseLocked}
              open={openKey === row.key}
              memoryTotalBytes={memoryTotalBytes}
              onToggleOpen={() => setOpenKey(openKey === row.key ? null : row.key)}
              onToggleCollapsed={() => toggleCollapsed(row.key)}
            />
          ))
        )}
      </div>
    </section>
  );
}

function FillBar({ fraction }: { fraction: number }) {
  return (
    <span
      aria-hidden
      className="absolute end-0 bottom-0 h-0.5 rounded-full bg-primary/50"
      style={{ width: `${Math.min(100, Math.max(0, fraction * 100))}%` }}
    />
  );
}

function ProcessTableRow({
  row,
  viewMode,
  collapseLocked,
  open,
  memoryTotalBytes,
  onToggleOpen,
  onToggleCollapsed,
}: {
  row: ProcessRow;
  viewMode: ProcessViewMode;
  collapseLocked: boolean;
  open: boolean;
  memoryTotalBytes: number;
  onToggleOpen: () => void;
  onToggleCollapsed: () => void;
}) {
  const { process, metrics } = row;
  return (
    <div role="rowgroup" className="border-b last:border-b-0">
      <div
        role="row"
        aria-expanded={open}
        tabIndex={0}
        onClick={onToggleOpen}
        onKeyDown={(event) => {
          // Keys on the nested chevron button activate that button, not the row.
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggleOpen();
          }
        }}
        className={cn(
          GRID,
          "relative cursor-pointer px-3 py-1.5 text-sm outline-none hover:bg-accent/50 focus-visible:bg-accent/50",
          open && "bg-accent/40",
        )}
      >
        {process.isT3Process ? (
          <span aria-hidden className="absolute inset-y-1 start-0 w-0.5 rounded-full bg-primary" />
        ) : null}
        <div role="cell" className="flex min-w-0 items-center gap-1 overflow-hidden">
          {viewMode === "tree" ? (
            <span
              aria-hidden
              className="shrink-0"
              style={{ width: `${Math.min(row.depth, MAX_INDENT_DEPTH) * 0.75}rem` }}
            />
          ) : null}
          {viewMode === "tree" ? (
            row.hasChildren ? (
              <button
                type="button"
                aria-label={process.name}
                aria-expanded={row.expanded}
                disabled={collapseLocked}
                className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleCollapsed();
                }}
              >
                {row.expanded ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
              </button>
            ) : (
              <span aria-hidden className="size-4 shrink-0" />
            )
          ) : null}
          <span className="min-w-0 truncate">{process.name}</span>
          {row.rolledUpCount > 0 ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {`+${row.rolledUpCount}`}
            </span>
          ) : null}
        </div>
        <div role="cell" className="text-end text-muted-foreground tabular-nums max-sm:hidden">
          {process.pid}
        </div>
        <div role="cell" className="relative text-end tabular-nums">
          <FillBar fraction={(metrics.cpu ?? 0) / 100} />
          <span className="relative">{formatPercent(metrics.cpu, 1)}</span>
        </div>
        <div role="cell" className="relative truncate text-end tabular-nums">
          <FillBar fraction={memoryTotalBytes > 0 ? metrics.rss / memoryTotalBytes : 0} />
          <span className="relative">{formatBytes(metrics.rss)}</span>
        </div>
      </div>
      {open ? <ProcessDetailTray process={process} /> : null}
    </div>
  );
}

function DetailItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words tabular-nums">{children}</dd>
    </div>
  );
}

function ProcessDetailTray({ process }: { process: HostMonitorProcess }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 bg-muted/40 px-3 py-3 text-sm sm:grid-cols-4 sm:ps-8">
      <DetailItem label="PID">{process.pid}</DetailItem>
      <DetailItem label="PPID">{process.ppid}</DetailItem>
      <DetailItem label="User">{process.user ?? "–"}</DetailItem>
      <DetailItem label="Uptime">{formatDuration(process.uptimeSeconds)}</DetailItem>
      <div className="col-span-2 flex min-w-0 flex-col gap-0.5 sm:col-span-4">
        <dt className="text-xs text-muted-foreground">Command</dt>
        <dd className="font-mono text-xs break-all">{process.command}</dd>
      </div>
    </dl>
  );
}
