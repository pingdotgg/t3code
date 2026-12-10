import type { TraceFileActivity } from "@t3tools/client-runtime/state/thread-trace";
import { part, plural, T, useGT } from "gt-react";
import { ArrowUpRightIcon, FileCode2Icon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { computeVirtualWindow } from "./tracePresentation";

type FileSortMode = "touches" | "writes" | "recent" | "path";
type FileFilterMode = "all" | "edited" | "read";

const FILE_ROW_HEIGHT = 50;

function splitPathParts(filePath: string): { readonly dir: string; readonly name: string } {
  const slashIndex = filePath.lastIndexOf("/");
  if (slashIndex === -1) return { dir: "", name: filePath };
  return {
    dir: filePath.slice(0, slashIndex + 1),
    name: filePath.slice(slashIndex + 1),
  };
}

export function TraceFilesView(props: {
  readonly files: ReadonlyArray<TraceFileActivity>;
  readonly onOpenDiff: (file: TraceFileActivity) => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FileFilterMode>("all");
  const [sort, setSort] = useState<FileSortMode>("touches");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(400);

  const viewportRef = useStableCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    setViewportHeight(node.clientHeight);
    return observeResize(node, ([entry]) => {
      if (entry) setViewportHeight(entry.contentRect.height);
    });
  });

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = props.files
    .filter((file) => {
      if (filter === "edited" && file.writes === 0) return false;
      if (filter === "read" && file.writes > 0) return false;
      if (normalizedQuery.length > 0 && !file.path.toLowerCase().includes(normalizedQuery)) {
        return false;
      }
      return true;
    })
    .toSorted((left, right) => {
      switch (sort) {
        case "writes":
          return (
            right.writes - left.writes ||
            right.totalTouches - left.totalTouches ||
            left.path.localeCompare(right.path)
          );
        case "recent":
          return right.lastTouchedMs - left.lastTouchedMs || left.path.localeCompare(right.path);
        case "path":
          return left.path.localeCompare(right.path);
        case "touches":
        default:
          return (
            right.totalTouches - left.totalTouches ||
            right.writes - left.writes ||
            left.path.localeCompare(right.path)
          );
      }
    });

  const windowSlice = computeVirtualWindow({
    scrollTop,
    viewportHeight,
    totalCount: filtered.length,
    rowHeight: FILE_ROW_HEIGHT,
  });
  const visibleRows = filtered.slice(windowSlice.startIndex, windowSlice.endIndex);

  const editedCount = props.files.filter((file) => file.writes > 0).length;

  if (props.files.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <FileCode2Icon aria-hidden className="size-6 text-muted-foreground/50" />
        <p className="text-sm font-medium text-foreground">
          <T>No files touched yet</T>
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          <T>File reads and edits across this thread and its subagents will appear here.</T>
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Filter & sort toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <div className="min-w-32 flex-1">
          <InputGroup>
            <InputGroupAddon align="inline-start">
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={gt`Filter files`}
              placeholder={gt`Filter files…`}
              size="sm"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
        </div>

        <ToggleGroup
          aria-label={gt`Filter by touch type`}
          size="segmented"
          variant="segmented"
          value={[filter]}
          onValueChange={(next) => {
            const picked = next[0] as FileFilterMode | undefined;
            if (picked) setFilter(picked);
          }}
        >
          <Toggle value="all">
            <T>All</T>
          </Toggle>
          <Toggle value="edited">{gt`Edited (${{ count: editedCount }})`}</Toggle>
          <Toggle value="read">
            <T>Read only</T>
          </Toggle>
        </ToggleGroup>

        <ToggleGroup
          aria-label={gt`Sort files`}
          size="segmented"
          variant="segmented"
          value={[sort]}
          onValueChange={(next) => {
            const picked = next[0] as FileSortMode | undefined;
            if (picked) setSort(picked);
          }}
        >
          <Toggle value="touches">
            <T>Hot</T>
          </Toggle>
          <Toggle value="writes">
            <T>Edits</T>
          </Toggle>
          <Toggle value="recent">
            <T>Recent</T>
          </Toggle>
        </ToggleGroup>
      </div>

      {/* Virtualized file attention list */}
      <div
        ref={viewportRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-y-auto px-2 py-1"
      >
        {filtered.length === 0 ? (
          <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">
            <T>No matching files</T>
          </div>
        ) : (
          <div role="list" aria-label={gt`Files touched`}>
            {windowSlice.topSpacerPx > 0 ? (
              <div aria-hidden style={{ height: windowSlice.topSpacerPx }} />
            ) : null}
            {visibleRows.map((file) => {
              const { dir, name } = splitPathParts(file.path);
              const heatWidth = Math.max(8, Math.round(file.heat * 100));
              const edited = file.writes > 0;
              return (
                <div
                  key={file.path}
                  role="listitem"
                  style={{ height: FILE_ROW_HEIGHT }}
                  className="group/file-row relative flex items-center gap-1 py-0.5"
                >
                  <button
                    type="button"
                    onClick={() => props.onOpenDiff(file)}
                    aria-label={gt`Open diff for ${{ path: file.path }}`}
                    className="relative flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden rounded-md px-2 text-left transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                  >
                    {/* Crisp bottom-edge attention heat bar (high legibility across themes) */}
                    <span
                      aria-hidden
                      className={cn(
                        "pointer-events-none absolute bottom-0 left-2 h-0.5 rounded-full",
                        edited ? "bg-warning/75" : "bg-info/60",
                      )}
                      style={{ width: `calc(${heatWidth}% - 1rem)` }}
                    />
                    <PierreEntryIcon
                      pathValue={file.path}
                      kind="file"
                      theme={resolvedTheme}
                      className="size-3.5 shrink-0"
                    />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-baseline gap-1.5">
                        <span className="shrink-0 text-xs font-medium text-foreground">{name}</span>
                        {dir ? (
                          <span className="min-w-0 flex-1 truncate font-mono text-3xs text-muted-foreground/80">
                            {dir}
                          </span>
                        ) : null}
                      </span>
                      <span className="flex min-w-0 items-center gap-1 overflow-hidden text-3xs text-muted-foreground">
                        {file.agents.slice(0, 2).map((agent) => (
                          <span
                            key={agent.agentId}
                            className="inline-flex min-w-0 shrink items-center gap-0.5 rounded-xs bg-muted/60 px-1 py-px"
                          >
                            <span className="max-w-24 truncate text-foreground/80">
                              {agent.agentTitle}
                            </span>
                            <span className="shrink-0 font-mono text-4xs tabular-nums opacity-75">
                              {agent.reads > 0 ? `${agent.reads}R` : ""}
                              {agent.reads > 0 && agent.writes > 0 ? "·" : ""}
                              {agent.writes > 0 ? `${agent.writes}E` : ""}
                            </span>
                          </span>
                        ))}
                        {file.agents.length > 2 ? (
                          <span className="shrink-0 font-mono text-4xs tabular-nums opacity-75">
                            +{file.agents.length - 2}
                          </span>
                        ) : null}
                      </span>
                    </span>

                    <span className="flex shrink-0 items-center gap-1.5 text-3xs tabular-nums">
                      {file.additions > 0 || file.deletions > 0 ? (
                        <span className="flex items-center gap-1 font-mono">
                          {file.additions > 0 ? (
                            <span className="text-diff-addition-foreground">+{file.additions}</span>
                          ) : null}
                          {file.deletions > 0 ? (
                            <span className="text-diff-deletion-foreground">-{file.deletions}</span>
                          ) : null}
                        </span>
                      ) : null}
                      {file.reads > 0 ? (
                        <span className="rounded-sm bg-info/12 px-1 py-0.5 font-mono text-4xs font-medium text-info-foreground">
                          {file.reads}R
                        </span>
                      ) : null}
                      {file.writes > 0 ? (
                        <span className="rounded-sm bg-warning/14 px-1 py-0.5 font-mono text-4xs font-medium text-warning-foreground">
                          {file.writes}E
                        </span>
                      ) : null}
                    </span>
                  </button>

                  <span className="shrink-0 opacity-50 transition-opacity group-hover/file-row:opacity-100 group-focus-within/file-row:opacity-100 pointer-coarse:opacity-100">
                    <SharedTooltipTrigger
                      render={
                        <Button
                          aria-label={gt`Open ${{ path: file.path }}`}
                          size="icon-micro"
                          variant="ghost-muted"
                          onClick={(event) => {
                            event.stopPropagation();
                            props.onOpenFile(file.path);
                          }}
                        >
                          <ArrowUpRightIcon aria-hidden />
                        </Button>
                      }
                      label={gt`Open file preview`}
                    />
                  </span>
                </div>
              );
            })}
            {windowSlice.bottomSpacerPx > 0 ? (
              <div aria-hidden style={{ height: windowSlice.bottomSpacerPx }} />
            ) : null}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-1.5 text-3xs text-muted-foreground tabular-nums">
        <span>
          {gt`${plural({ count: filtered.length }, { one: part`${{ count: filtered.length }} file`, other: part`${{ count: filtered.length }} files` })}`}
        </span>
        <span>
          <T>Click a file to open Diff</T>
        </span>
      </div>
    </div>
  );
}
