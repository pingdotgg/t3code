import type { ProjectEntry } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";
import type { Ref } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

import { WorkspaceUploadToolbarMenu } from "./FileUploadControls";

export function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

export function buildTreeEntries(
  directoryEntries: readonly ProjectEntry[],
  searchEntries: readonly ProjectEntry[],
  searchPending: boolean,
  query: string,
) {
  const result = new Map(directoryEntries.map((entry) => [entry.path, entry]));
  if (query.trim() && !searchPending) {
    for (const entry of searchEntries) {
      if (!result.has(entry.path)) result.set(entry.path, entry);
      const segments = entry.path.split("/");
      for (let index = 1; index < segments.length; index++) {
        const path = segments.slice(0, index).join("/");
        if (!result.has(path)) result.set(path, { path, kind: "directory" });
      }
    }
  }
  const entries = [...result.values()];
  const entryKinds: ReadonlyMap<string, ProjectEntry["kind"]> = new Map(
    entries.map((entry) => [entry.path, entry.kind] as const),
  );
  const treePaths = entries.map(treePath);
  const directories = entries.filter((entry) => entry.kind === "directory");
  const directoryPaths = directories.map(treePath);
  // Expanding a folder lists it, and an ignored one such as `node_modules` can hold tens of
  // thousands, so expand all skips ignored folders. They still open by hand.
  const expandableDirectoryPaths = directories.filter((entry) => !entry.ignored).map(treePath);
  return { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths };
}

export function FileBrowserSubheader({
  ref,
  isPending,
  onRefresh,
  projectName,
  query,
  onSearchValueChange,
  onCloseSearch,
  canUpload,
  onUploadFiles,
  onUploadFolder,
  onUploadToFolder,
  showToggleAll,
  collapsesAll,
  onToggleAllDirectories,
}: {
  readonly ref: Ref<HTMLInputElement>;
  readonly isPending: boolean;
  readonly onRefresh: () => void;
  readonly projectName: string;
  readonly query: string;
  readonly onSearchValueChange: (value: string) => void;
  readonly onCloseSearch: () => void;
  readonly canUpload: boolean;
  readonly onUploadFiles: () => void;
  readonly onUploadFolder: () => void;
  readonly onUploadToFolder?: (() => void) | undefined;
  readonly showToggleAll: boolean;
  readonly collapsesAll: boolean;
  readonly onToggleAllDirectories: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
      data-surface-subheader
    >
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt("Refresh workspace files")}
            onClick={onRefresh}
          />
        }
        label={isPending ? gt("Refreshing…") : gt("Refresh files")}
      >
        <RefreshIcon refreshing={isPending} />
      </SharedTooltipTrigger>
      <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
        {/* Native search inputs clear on Escape even during IME composition. */}
        <InputGroupInput
          dir="ltr"
          ref={ref}
          type="text"
          role="searchbox"
          name="project-files-search"
          size="sm"
          value={query}
          aria-label={gt("Search {projectName} files", { projectName })}
          placeholder={gt("Search files")}
          data-workspace-focus-default
          spellCheck={false}
          onChange={(event) => onSearchValueChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            if (query || event.repeat) {
              event.preventDefault();
              event.stopPropagation();
              if (query) onCloseSearch();
              return;
            }
            onCloseSearch();
            event.currentTarget.blur();
          }}
        />
      </InputGroup>
      {canUpload ? (
        <WorkspaceUploadToolbarMenu
          onUploadFiles={onUploadFiles}
          onUploadFolder={onUploadFolder}
          onUploadToFolder={onUploadToFolder}
        />
      ) : null}
      {showToggleAll ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={collapsesAll ? gt("Collapse all folders") : gt("Expand all folders")}
              onClick={onToggleAllDirectories}
            />
          }
          label={collapsesAll ? gt("Collapse all folders") : gt("Expand all folders")}
        >
          {collapsesAll ? (
            <ChevronsDownUpIcon className="size-3.5" />
          ) : (
            <ChevronsUpDownIcon className="size-3.5" />
          )}
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
