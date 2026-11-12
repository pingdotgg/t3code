import type { GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { T, useGT } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import {
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";

import {
  areAllDirectoriesExpanded,
  setAllDirectoriesExpanded,
  subscribeOncePerTask,
} from "../files/fileTreeExpansion";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup } from "../ui/menu";
import {
  buildDiffFileTreeUpdates,
  compareDiffFileTreeEntries,
  collectDirectoryPaths,
  diffFileTreeModel,
  diffFileTreeReviewEntries,
  type DiffFileTreeEntry,
} from "./diffFileTree.logic";
import { diffFileTreePositions } from "@t3tools/client-runtime/diff-file-order";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export type { DiffFileTreeEntry } from "./diffFileTree.logic";

// Session-only: a remounted tree with the same expansionKey collapses the folders it left collapsed,
// including folders from later diff pages once they load again.
const collapsedDirectoriesByExpansionKey = new Map<string, ReadonlyArray<string>>();

interface DiffFileTreeProps {
  readonly entries: ReadonlyArray<DiffFileTreeEntry>;
  readonly expansionKey?: string | undefined;
  /** All files affected by review actions, including folder descendants hidden by filters. */
  readonly reviewEntries?: ReadonlyArray<DiffFileTreeEntry>;
  /** Called with the file's path when the reader picks a file row. */
  readonly onSelectFile: (path: string) => void;
  readonly selectedPath?: string | null;
  readonly revealRequestId?: number;
  readonly ariaLabel: string;
  readonly headerAccessory?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly headerLabel?: string;
  readonly onReviewFiles?: ((paths: ReadonlyArray<string>, reviewed: boolean) => void) | undefined;
}

export function DiffFileTree({
  entries,
  expansionKey,
  reviewEntries = entries,
  onSelectFile,
  selectedPath = null,
  revealRequestId = 0,
  ariaLabel,
  headerAccessory,
  footer,
  className,
  headerLabel,
  onReviewFiles,
}: DiffFileTreeProps) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const paths = entries.map((entry) => entry.path);
  const presented = diffFileTreeModel(paths);
  const modelPaths = presented.paths;
  const icons = presented.icons;
  const directoryPaths = collectDirectoryPaths(modelPaths);
  const positions = diffFileTreePositions(modelPaths);
  const [ordering] = useState(() => {
    let currentPositions: ReadonlyMap<string, number> = new Map();
    return {
      sort: compareDiffFileTreeEntries(() => currentPositions),
      update: (nextPositions: ReadonlyMap<string, number>) => {
        currentPositions = nextPositions;
      },
    };
  });
  const gitStatus: ReadonlyArray<GitStatusEntry> = entries.map((entry) => ({
    path: presented.modelPath(entry.path),
    status: entry.status,
  }));
  const syncingSelectionRef = useRef(false);
  const handledRevealRef = useRef<{
    path: string;
    revealRequestId: number;
  } | null>(null);
  const mountedPresentationRef = useRef<ReturnType<typeof diffFileTreeModel> | null>(null);

  // The tree model keeps the first selection handler it was given.
  const handleSelectionChange = useStableCallback((selectedPaths: ReadonlyArray<string>) => {
    if (syncingSelectionRef.current) return;
    const modelPath = selectedPaths.at(-1);
    if (modelPath && modelPaths.includes(modelPath)) {
      onSelectFile(presented.selectionPath(modelPath));
    }
  });

  const decorations = new Map<string, { total: number; reviewed: number; unresolved: number }>();
  for (const entry of reviewEntries) {
    const path = presented.modelPath(entry.path);
    const parts = path.split("/");
    const paths = [
      path,
      ...parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/") + "/"),
    ];
    for (const path of paths) {
      const previous = decorations.get(path) ?? { total: 0, reviewed: 0, unresolved: 0 };
      decorations.set(path, {
        total: previous.total + 1,
        reviewed: previous.reviewed + Number(entry.reviewed === true),
        unresolved: previous.unresolved + (entry.unresolvedComments ?? 0),
      });
    }
  }
  const decorationVersion = JSON.stringify([...decorations]);
  const renderRowDecoration = useStableCallback(
    ({ item }: { item: { kind: string; path: string } }) => {
      const state = decorations.get(
        item.kind === "directory" && !item.path.endsWith("/") ? `${item.path}/` : item.path,
      );
      if (!state) return null;
      const count = state.unresolved;
      const reviewed = state.reviewed === state.total;
      if (!reviewed && count === 0) return null;
      return {
        text: `${reviewed ? "✓" : ""}${count > 0 ? ` ${count}` : ""}`.trim(),
        title: `${reviewed ? "Reviewed. " : ""}${count > 0 ? `${count} unresolved or pending comments` : ""}`,
      };
    },
  );
  const { model } = useFileTree({
    density: "compact",
    flattenEmptyDirectories: true,
    initialExpansion: "open",
    icons,
    onSelectionChange: handleSelectionChange,
    paths: [],
    search: false,
    sort: ordering.sort,
    unsafeCSS: `${PIERRE_TREE_UNSAFE_CSS}
      /* Preserve both the review check and count in Pierre's custom decoration lane. */
      [data-item-section='decoration'] { min-width: max-content; }
      [data-item-section='decoration'] > span { flex: none; max-width: none; }
    `,
    composition: {
      contextMenu: { enabled: false, triggerMode: "right-click" },
    },
    renderRowDecoration,
  });
  // The folders shown under expansionKey that already have their saved state applied.
  const appliedDirectories = useRef<{ key: string; paths: ReadonlySet<string> } | null>(null);
  const rememberCollapsedDirectories = useStableCallback(() => {
    const applied = appliedDirectories.current;
    if (expansionKey === undefined || applied?.key !== expansionKey) return;
    // Folders not loaded right now keep their saved state.
    const collapsed = new Set(collapsedDirectoriesByExpansionKey.get(expansionKey));
    for (const path of applied.paths) {
      const directory = model.getItem(path);
      if (directory === null || !("isExpanded" in directory)) continue;
      if (directory.isExpanded()) collapsed.delete(path);
      else collapsed.add(path);
    }
    collapsedDirectoriesByExpansionKey.set(expansionKey, [...collapsed]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records folder collapses from the imperative Pierre file tree model
  useEffect(
    () => subscribeOncePerTask(model, rememberCollapsedDirectories),
    [model, rememberCollapsedDirectories],
  );
  const allDirectoriesExpanded = useSyncExternalStore(
    (listener) => subscribeOncePerTask(model, listener),
    () => areAllDirectoriesExpanded(model, directoryPaths),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the icon set into the imperative Pierre file tree model
  useEffect(() => {
    model.setIcons(icons);
  }, [icons, model]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies path updates, ordering and git status to the imperative Pierre file tree model
  useEffect(() => {
    ordering.update(positions);
    const mounted = mountedPresentationRef.current;
    if (mounted?.paths === modelPaths) return;
    mountedPresentationRef.current = presented;
    if (mounted === null) {
      model.resetPaths(modelPaths);
    } else if (mounted.paths.every((path, index) => modelPaths[index] === path)) {
      const updates = buildDiffFileTreeUpdates(mounted.paths, modelPaths);
      if (updates.length > 0) model.batch(updates);
    } else {
      // A reset can turn a file path into a directory. Carry selection and focus
      // through real paths so paging keeps the same file without revealing it again.
      const focusedPath = model.getFocusedPath();
      const nextFocusedPath =
        focusedPath === null ? null : presented.modelPath(mounted.selectionPath(focusedPath));
      const selectedPaths = model
        .getSelectedPaths()
        .map((path) => presented.modelPath(mounted.selectionPath(path)))
        .filter((path) => path.endsWith("/") || modelPaths.includes(path));
      const collapsedDirectories = directoryPaths.filter((path) => {
        const directory = model.getItem(path);
        return directory !== null && "isExpanded" in directory && !directory.isExpanded();
      });
      syncingSelectionRef.current = true;
      model.resetPaths(modelPaths);
      for (const path of model.getSelectedPaths()) model.getItem(path)?.deselect();
      for (const path of selectedPaths) model.getItem(path)?.select();
      queueMicrotask(() => {
        syncingSelectionRef.current = false;
      });
      for (const path of collapsedDirectories) {
        const directory = model.getItem(path);
        if (directory !== null && "collapse" in directory) directory.collapse();
      }
      if (
        nextFocusedPath !== null &&
        (modelPaths.includes(nextFocusedPath) || directoryPaths.includes(nextFocusedPath))
      ) {
        model.focusPath(nextFocusedPath);
      }
    }
    if (expansionKey !== undefined) {
      const applied = appliedDirectories.current;
      const shown = applied?.key === expansionKey ? applied.paths : new Set<string>();
      const collapsed = collapsedDirectoriesByExpansionKey.get(expansionKey) ?? [];
      for (const path of directoryPaths) {
        if (shown.has(path)) continue;
        const directory = model.getItem(path);
        if (directory === null || !("expand" in directory)) continue;
        if (collapsed.includes(path)) directory.collapse();
        else directory.expand();
      }
      appliedDirectories.current = { key: expansionKey, paths: new Set(directoryPaths) };
    }
  }, [directoryPaths, expansionKey, model, modelPaths, ordering, positions, presented]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands ancestors, selects and scrolls to the requested file in the Pierre tree model
  useEffect(() => {
    model.setGitStatus(gitStatus);
  }, [gitStatus, model]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the imperative tree decorations after review state changes.
  useEffect(() => {
    // Pierre ignores unchanged git statuses, so reviewed/comment-only updates need a render
    // of the existing tree. This preserves its scroll, selection, and folder expansion.
    if (model.getFileTreeContainer()) model.render({});
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Review marks change the row decoration without changing Git status or tree paths.
  }, [decorationVersion, model]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize external file selection into the imperative tree and its scroll position.
  useEffect(() => {
    if (selectedPath === null) {
      handledRevealRef.current = null;
      return;
    }
    const modelPath = presented.modelPath(selectedPath);
    const item = model.getItem(modelPath);
    if (item === null || item.isDirectory()) {
      handledRevealRef.current = null;
      return;
    }
    const handled = handledRevealRef.current;
    if (handled?.path === selectedPath && handled.revealRequestId === revealRequestId) {
      return;
    }
    handledRevealRef.current = { path: selectedPath, revealRequestId };
    syncingSelectionRef.current = true;
    for (const path of model.getSelectedPaths()) {
      if (path !== modelPath) model.getItem(path)?.deselect();
    }
    let ancestor = "";
    for (const segment of modelPath.split("/").slice(0, -1)) {
      ancestor += `${segment}/`;
      const directory = model.getItem(ancestor);
      if (directory !== null && "expand" in directory) directory.expand();
    }
    item.select();
    model.scrollToPath(modelPath, { offset: "nearest" });
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
  }, [model, presented, revealRequestId, selectedPath]);

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-background", className)}>
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 text-xs text-muted-foreground in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <span className="px-1 font-medium text-foreground">{headerLabel ?? gt("Files")}</span>
        <span className="ml-auto tabular-nums">{entries.length}</span>
        {headerAccessory}
        {directoryPaths.length > 0 ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={
                  allDirectoriesExpanded ? gt`Collapse all folders` : gt`Expand all folders`
                }
                onClick={() =>
                  setAllDirectoriesExpanded(model, directoryPaths, !allDirectoriesExpanded)
                }
              />
            }
            label={allDirectoriesExpanded ? gt`Collapse all folders` : gt`Expand all folders`}
          >
            {allDirectoriesExpanded ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <FileTree
        model={model}
        aria-label={ariaLabel}
        onClickCapture={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          // Pierre emits no change for its sole selected row; read before the click to avoid double reveals.
          const selected = model.getSelectedPaths();
          const path = selected.length === 1 ? selected[0] : undefined;
          if (!path || !modelPaths.includes(path)) return;
          const clickedSelectedRow = event.nativeEvent
            .composedPath()
            .some(
              (node) => node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
            );
          if (clickedSelectedRow) onSelectFile(presented.selectionPath(path));
        }}
        className="min-h-0 min-w-0 flex-1 overflow-hidden"
        style={pierreTreeStyle(resolvedTheme)}
        onPointerOver={titleClippedPierreTreeRow}
        {...(onReviewFiles
          ? {
              renderContextMenu: (item, context) => {
                const matches = diffFileTreeReviewEntries(
                  reviewEntries,
                  model.getSelectedPaths().map(presented.selectionPath),
                  presented.selectionPath(item.path),
                );
                if (matches.length === 0) return null;
                const paths = matches.map((entry) => entry.path);
                const canMarkReviewed = matches.some((entry) => !entry.reviewed);
                const canMarkUnreviewed = matches.some((entry) => entry.reviewed);
                return (
                  <Menu
                    open
                    onOpenChange={(open) => {
                      if (!open) context.close();
                    }}
                  >
                    <MenuPopup
                      anchor={context.anchorElement}
                      data-file-tree-context-menu-root="true"
                      align="start"
                    >
                      {canMarkReviewed ? (
                        <MenuItem
                          onClick={() => {
                            onReviewFiles(paths, true);
                            context.close();
                          }}
                        >
                          <T>Mark as reviewed</T>
                        </MenuItem>
                      ) : null}
                      {canMarkUnreviewed ? (
                        <MenuItem
                          onClick={() => {
                            onReviewFiles(paths, false);
                            context.close();
                          }}
                        >
                          <T>Mark as unreviewed</T>
                        </MenuItem>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                );
              },
            }
          : {})}
      />
      {footer}
    </div>
  );
}
