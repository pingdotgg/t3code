import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type ProjectEntry,
} from "@t3tools/contracts";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import {
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { FileBrowserSubheader, buildTreeEntries, treePath } from "./FileBrowserSubheader";
import {
  WorkspaceUploadConflictDialog,
  WorkspaceUploadInput,
  WorkspaceUploadProgressBanner,
} from "./FileUploadControls";
import { joinHostPath } from "./filePath";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  onlyChildren,
  readExpandedDirectories,
  setAllDirectoriesExpanded,
  writeExpandedDirectories,
} from "./fileTreeExpansion";
import { buildFileTreePathUpdates, shouldRebuildFileTree } from "./fileTreePathReconciliation";
import { candidatesFromFileList, makeExternalUploadDropHandlers } from "./fileTreeUploadDrop";
import { loadFileAncestors } from "./loadFileAncestors";
import { getProjectFileQueryAtom, getUnsavedProjectFile } from "./projectFilesQueryState";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useFileBrowserEntryContextMenu } from "./useFileBrowserEntryContextMenu";
import { useWorkspaceFileUpload } from "./useWorkspaceFileUpload";
import { useProjectPathSearch } from "~/state/queries";
import { useEnvironmentScope } from "~/state/session";
import { isHTMLElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { cn, isMacPlatform } from "~/lib/utils";
import { type PreviewAction, subscribePreviewAction } from "../preview/previewActionBus";

interface FileBrowserPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  selectedPath: string | null;
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string) => void;
  onOpenFilePreview?: (relativePath: string) => void;
  onSelectedFilesChange?: (paths: readonly string[]) => void;
  /** Host-folder entries use absolute paths. Avoid full traversal: disable expand-all and search only
   * loaded folders. */
  hostFolder?: boolean;
  onRefreshSelectedFile?: () => void;
  workspaceMutationId: string | null;
  answersPanelFind?: boolean;
}

// A symlink to its own parent lists itself as an only child without end.
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  selectedPath: requestedPath,
  selectedPathRevealId,
  onOpenFile,
  onOpenFilePreview,
  onSelectedFilesChange,
  onRefreshSelectedFile,
  workspaceMutationId,
  hostFolder = false,
  answersPanelFind = false,
}: FileBrowserPanelProps) {
  const selectedPath =
    requestedPath && !hostFolder ? projectEntryPath(requestedPath) : requestedPath;
  const hostEntryPath = (path: string) => joinHostPath(cwd, path);
  const panelPath = hostFolder ? hostEntryPath : projectPanelPath;
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const {
    entries: directoryEntries,
    load,
    refresh,
    revalidate,
    ready,
    error,
    isPending,
    loadingDirectories,
  } = useDirectoryEntries(environmentId, cwd);
  const [query, setQuery] = useState("");
  const rebuildingTreeRef = useRef(false);
  const [expandAll, setExpandAll] = useState(false);
  const pathSearch = useProjectPathSearch(
    { environmentId, cwd: hostFolder ? null : cwd, query: query.trim().slice(0, 256) },
    200,
    undefined,
    messages,
  );
  const { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths } =
    buildTreeEntries(directoryEntries, pathSearch.entries, pathSearch.isPending, query);
  const entryKindsRef = useRef(entryKinds);
  const previousTreePathsRef = useRef<readonly string[] | null>(null);
  const syncingSelectionRef = useRef(false);
  const selectedFilesRef = useRef<readonly string[]>([]);
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);
  // Tree path of the revealed row. Folders restored or loaded later insert rows above it, so each
  // path update scrolls to it again until the user takes over the scroll position.
  const followedRevealRef = useRef<string | null>(null);

  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope) && !hostFolder;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadDirectoryRef = useRef("");
  const [dropTargetDirectory, setDropTargetDirectory] = useState<string | null>(null);

  const openFilePicker = useStableCallback((targetDirectory: string) => {
    pendingUploadDirectoryRef.current = targetDirectory;
    fileInputRef.current?.click();
  });

  const openFolderPicker = useStableCallback((targetDirectory: string) => {
    pendingUploadDirectoryRef.current = targetDirectory;
    folderInputRef.current?.click();
  });

  const { captureContextMenuPointer, showEntryContextMenu } = useFileBrowserEntryContextMenu({
    environmentId,
    cwd,
    hostFolder,
    canWriteFiles,
    entryKinds,
    onOpenFilePreview,
    onUploadFiles: openFilePicker,
    onUploadFolder: openFolderPicker,
    selectedFilesRef,
  });

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController({ mentionPath: panelPath });
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          showEntryContextMenu(item, context);
        },
      },
    },
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      // Update drag selection even for reveals so subsequent drags cannot use stale paths.
      dragMention.handleSelectionChange(selectedPaths);
      selectedFilesRef.current = selectedPaths.filter((path) => !path.endsWith("/"));
      onSelectedFilesChange?.(selectedFilesRef.current.map(panelPath));
      if (syncingSelectionRef.current) return;
      if (dragMention.isDragInProgress()) {
        return;
      }
      const selectedPath = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (selectedPath && entryKindsRef.current.get(selectedPath) === "file") {
        treeSelectionPathRef.current = selectedPath;
        onOpenFile(panelPath(selectedPath));
      }
    },
    paths: [],
    renderRowDecoration: ({ item, row }) => {
      const path = item.path.replace(/\/$/, "");
      const open = row.kind === "directory" && row.isExpanded;
      // Pierre calls this for the rows it renders, which is the only sign of what is on screen.
      revalidateDirectory(open ? path : path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      return open && loadingDirectoriesRef.current.has(path)
        ? { icon: "t3-tree-icon-loading", title: gt("Loading…") }
        : null;
    },
    search: false,
    // Pierre reports a trimmed, lowercased query; only its close (Escape in the tree) changes the field.
    onSearchChange: (value) => {
      if (value === null && !rebuildingTreeRef.current) setQuery("");
    },
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- makes the Pierre tree model re-render row decorations when loading directories change
  useEffect(() => {
    if (loadingDirectoriesRef.current === loadingDirectories) return;
    loadingDirectoriesRef.current = loadingDirectories;
    model.setComposition(model.getComposition());
  }, [loadingDirectories, loadingDirectoriesRef, model]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the selection lives in the Pierre tree model, which is gone once this panel unmounts
  useEffect(() => () => onSelectedFilesChange?.([]), [onSelectedFilesChange]);
  const search = useFileTreeSearch(model);
  // Pierre restores the unfiltered tree when a search has no matches.
  const hasNoSearchMatches = search.value.trim().length > 0 && search.matchingPaths.length === 0;
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, expandableDirectoryPaths),
  );
  const collapsesAll = expandAll || allDirectoriesExpanded;
  const toggleAllDirectories = () => {
    const expanded = !collapsesAll;
    setExpandAll(expanded);
    setAllDirectoriesExpanded(
      model,
      expanded ? expandableDirectoryPaths : directoryPaths,
      expanded,
    );
  };
  const closeSearch = () => {
    setQuery("");
    search.close();
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  };
  const onPanelAction = useEffectEvent((action: PreviewAction) => {
    // Hidden panel tabs stay mounted; only the visible Files tab answers.
    if (action === "find" && searchInputRef.current?.getClientRects().length) focusSearch();
  });
  const ownerWindow = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the panel find command, which fires while focus is anywhere in the right panel
  useEffect(() => {
    if (!answersPanelFind) return;
    return subscribePreviewAction(onPanelAction, ownerWindow.document);
  }, [answersPanelFind, ownerWindow]);
  const expandedPathsRef = useRef(new Set<string>());
  const uploadedExpandedPathsRef = useRef(new Set<string>());
  const expansionRoot = `${environmentId}:${cwd}`;
  // Folders expanded when the panel last unmounted; each reopens once lazy loading lists it.
  const [pendingExpandedPaths] = useState(() => new Set(readExpandedDirectories(expansionRoot)));
  // Folders just opened and not listed yet, with how many only-child folders may open below each.
  // Pierre merges such a chain into one row that takes its open state from the last folder.
  const openingPathsRef = useRef(new Map<string, number>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the Pierre tree model to load directories as they are expanded
  useEffect(() => {
    const currentPaths = new Set(directoryPaths);
    for (const path of expandedPathsRef.current) {
      if (!currentPaths.has(path)) expandedPathsRef.current.delete(path);
    }
    for (const path of openingPathsRef.current.keys()) {
      if (!currentPaths.has(path)) openingPathsRef.current.delete(path);
    }
    let childrenByParent: ReadonlyMap<string, ProjectEntry | null> | null = null;
    const openOnlyChild = (path: string) => {
      const remaining = openingPathsRef.current.get(path);
      if (remaining === undefined) return;
      if (childrenByParent === null) childrenByParent = onlyChildren(directoryEntries);
      const child = childrenByParent.get(path.replace(/\/$/, ""));
      if (child === undefined) return;
      // Like expand all, leave an ignored folder such as `node_modules` to open by hand.
      const opensChild =
        child?.kind === "directory" &&
        (!child.ignored ||
          directoryEntries.some((entry) => entry.ignored && treePath(entry) === path));
      if (!opensChild || remaining === 0) {
        openingPathsRef.current.delete(path);
        return;
      }
      const childItem = model.getItem(treePath(child));
      // The listing reaches the tree after this effect, which notifies again.
      if (!childItem || !("expand" in childItem)) return;
      openingPathsRef.current.delete(path);
      if (childItem.isExpanded()) return;
      openingPathsRef.current.set(treePath(child), remaining - 1);
      childItem.expand();
    };
    // Restoring calls item.expand(), which notifies subscribers synchronously.
    const loadExpanded = coalesceReentrantCalls(() => {
      if (model.isSearchOpen()) return;
      let changed = false;
      for (const path of directoryPaths) {
        const item = model.getItem(path);
        const restored =
          item?.isDirectory() &&
          (pendingExpandedPaths.delete(path) || uploadedExpandedPathsRef.current.delete(path));
        if (restored && item && "expand" in item) item.expand();
        if (item?.isDirectory() && "isExpanded" in item && item.isExpanded()) {
          if (!expandedPathsRef.current.has(path)) {
            expandedPathsRef.current.add(path);
            changed = true;
            if (!restored && !openingPathsRef.current.has(path)) {
              openingPathsRef.current.set(path, MAX_FOLDERS_OPENED_WITH_PARENT);
            }
            void load(path.replace(/\/$/, ""));
          }
          openOnlyChild(path);
        } else {
          if (item?.isDirectory() && expandedPathsRef.current.has(path)) setExpandAll(false);
          openingPathsRef.current.delete(path);
          if (expandedPathsRef.current.delete(path)) changed = true;
        }
      }
      if (changed) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...pendingExpandedPaths,
          ...uploadedExpandedPathsRef.current,
        ]);
      }
    });
    loadExpanded();
    return model.subscribe(loadExpanded);
  }, [
    directoryEntries,
    directoryPaths,
    expandedPathsRef,
    expansionRoot,
    load,
    model,
    openingPathsRef,
    pendingExpandedPaths,
    uploadedExpandedPathsRef,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes ignored-file status into the imperative Pierre tree model
  useEffect(() => {
    model.setGitStatus(
      entries
        .filter((entry) => entry.ignored)
        .map((entry) => ({
          path: treePath(entry),
          status: "ignored",
        })),
    );
  }, [entries, model]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected file's ancestor directories and aborts on cleanup
  useEffect(() => {
    if (!selectedPath) return;
    const controller = new AbortController();
    void loadFileAncestors(selectedPath, load, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [load, selectedPath]);
  const stopFollowingReveal = () => {
    followedRevealRef.current = null;
  };
  const handleSearchValueChange = (value: string) => {
    if (value.trim().length === 0) search.close();
    else search.setValue(value);
    setQuery(value);
  };
  const refreshDirectories = () => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
  };
  const handleUploadSettled = useStableCallback(
    (summary: {
      readonly targetDirectories: ReadonlyArray<string>;
      readonly overwrittenPaths: ReadonlyArray<string>;
    }) => {
      refreshDirectories();
      if (query.trim()) pathSearch.refresh();
      let expandedAny = false;
      for (const directory of summary.targetDirectories) {
        if (!directory) continue;
        const segments = directory.split("/").filter(Boolean);
        let ancestor = "";
        for (const segment of segments) {
          ancestor = ancestor ? `${ancestor}/${segment}` : segment;
          const folderTreePath = `${ancestor}/`;
          uploadedExpandedPathsRef.current.add(folderTreePath);
          expandedPathsRef.current.add(folderTreePath);
          expandedAny = true;
          void load(ancestor, true);
          const item = model.getItem(folderTreePath);
          if (item && "expand" in item && !item.isExpanded()) item.expand();
        }
      }
      if (expandedAny) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...uploadedExpandedPathsRef.current,
        ]);
      }
      if (!hostFolder) {
        for (const overwrittenPath of summary.overwrittenPaths) {
          if (getUnsavedProjectFile(environmentId, cwd, overwrittenPath) !== null) {
            continue;
          }
          appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, overwrittenPath));
          if (selectedPath === overwrittenPath) onRefreshSelectedFile?.();
        }
      }
    },
  );
  const upload = useWorkspaceFileUpload({
    environmentId,
    cwd,
    hostFolder,
    onBatchSettled: handleUploadSettled,
  });
  const handleFilesPicked = useStableCallback((files: ReadonlyArray<File>) => {
    upload.enqueueCandidates(candidatesFromFileList(files), pendingUploadDirectoryRef.current);
  });
  const externalDropHandlers = makeExternalUploadDropHandlers({
    canUpload: upload.canWriteFiles,
    isInternalDragInProgress: () => dragMention.isDragInProgress(),
    entryKinds,
    dropTargetDirectory,
    setDropTargetDirectory,
    beginDrop: upload.beginDrop,
  });
  const handleRefresh = () => {
    refreshDirectories();
    if (query.trim()) pathSearch.refresh();
    onRefreshSelectedFile?.();
  };
  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: () => {
      refreshDirectories();
      if (query.trim()) pathSearch.refresh();
    },
    resourceKey: `files:${environmentId}:${cwd}`,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies tree path changes to the imperative Pierre tree model as a reset or batch update
  useEffect(() => {
    if (!ready) return;
    if (previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    const previousTreePaths = previousTreePathsRef.current;
    previousTreePathsRef.current = treePaths;
    if (previousTreePaths === null) {
      model.resetPaths(treePaths);
      return;
    }
    const updates = buildFileTreePathUpdates(previousTreePaths, treePaths);
    if (shouldRebuildFileTree(previousTreePaths, treePaths, updates)) {
      // A reset keeps old search matches, so search closes first and recomputes afterwards.
      const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
      rebuildingTreeRef.current = true;
      if (activeSearch !== null) model.closeSearch();
      model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] });
      if (activeSearch !== null) model.setSearch(activeSearch);
      rebuildingTreeRef.current = false;
    } else if (updates.length > 0) {
      model.batch(updates);
    } else {
      return;
    }
    if (followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" });
    }
  }, [entryKinds, entryKindsRef, expandedPathsRef, model, ready, treePaths]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands every directory in the Pierre tree model while expand-all is on and no search is active
  useEffect(() => {
    if (expandAll && !query.trim())
      setAllDirectoriesExpanded(model, expandableDirectoryPaths, true);
  }, [expandableDirectoryPaths, expandAll, model, query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals an externally selected path in the Pierre tree model by expanding, selecting and scrolling
  useEffect(() => {
    if (!selectedPath) {
      handledRevealRef.current = null;
      followedRevealRef.current = null;
      return;
    }
    const selectedKind = entryKinds.get(selectedPath);
    if (selectedKind === undefined) {
      handledRevealRef.current = null;
      return;
    }
    const revealRequest = { path: selectedPath, revealId: selectedPathRevealId };
    const handledReveal = handledRevealRef.current;
    // Refresh rebuilds treePaths; replaying handled reveals would close search and steal focus.
    if (
      handledReveal?.path === revealRequest.path &&
      handledReveal.revealId === revealRequest.revealId
    ) {
      return;
    }
    const selectedTreePath = selectedKind === "directory" ? `${selectedPath}/` : selectedPath;
    const selectedItem = model.getItem(selectedTreePath);
    if (!selectedItem) return;

    // Reveal only external selections; tree selections are visible and re-revealing would close search.
    const selectedInTree = model
      .getSelectedPaths()
      .some((path) => path.replace(/\/$/, "") === selectedPath);
    if (selectedInTree && treeSelectionPathRef.current === selectedPath) {
      treeSelectionPathRef.current = null;
      handledRevealRef.current = revealRequest;
      followedRevealRef.current = null;
      return;
    }
    treeSelectionPathRef.current = null;
    handledRevealRef.current = revealRequest;

    syncingSelectionRef.current = true;
    setQuery("");
    model.closeSearch();
    for (const path of model.getSelectedPaths()) {
      model.getItem(path)?.deselect();
    }

    // Directory paths include trailing slashes; ancestor lookups must match.
    const segments = selectedPath.split("/");
    let ancestorPath = "";
    for (const segment of segments.slice(0, -1)) {
      ancestorPath = ancestorPath ? `${ancestorPath}/${segment}` : segment;
      const item = model.getItem(`${ancestorPath}/`) ?? model.getItem(ancestorPath);
      if (item && "expand" in item) item.expand();
    }

    if ("expand" in selectedItem) selectedItem.expand();
    selectedItem.select();
    model.scrollToPath(selectedTreePath, {
      focus: true,
      offset: "center",
    });
    followedRevealRef.current = selectedTreePath;
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
  }, [entryKinds, model, selectedPath, selectedPathRevealId, treeSelectionPathRef]);

  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 flex-col bg-background",
        dropTargetDirectory !== null && "ring-2 ring-inset ring-primary/60",
      )}
      data-file-browser-panel={`${environmentId}:${cwd}`}
      data-upload-drop-target={dropTargetDirectory ?? undefined}
      data-panel-find-responder={answersPanelFind ? "" : undefined}
      // Capture runs before the tree's shadow-internal row handler opens the menu.
      onContextMenuCapture={captureContextMenuPointer}
      // Capture dragstart before the tree selects the row so selection sees the drag flag.
      onDragStartCapture={(event) => dragMention.handleDragStart(event.nativeEvent)}
      onDragEnd={() => dragMention.handleDragEnd((path) => model.getItem(path)?.deselect())}
      onDragEnter={externalDropHandlers.onDragEnter}
      onDragOver={externalDropHandlers.onDragOver}
      onDragLeave={externalDropHandlers.onDragLeave}
      onDrop={externalDropHandlers.onDrop}
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      onKeyDown={(event) => {
        stopFollowingReveal();
        const isModPressed = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
        if (!isModPressed || event.altKey || event.shiftKey || !resolveEventKeys(event).has("f"))
          return;
        event.preventDefault();
        focusSearch();
      }}
    >
      <FileBrowserSubheader
        ref={searchInputRef}
        isPending={isPending}
        onRefresh={handleRefresh}
        projectName={projectName}
        query={query}
        onSearchValueChange={handleSearchValueChange}
        onCloseSearch={closeSearch}
        canUpload={upload.canWriteFiles}
        onUploadFiles={() => openFilePicker("")}
        onUploadFolder={() => openFolderPicker("")}
        showToggleAll={directoryPaths.length > 0 && !hostFolder}
        collapsesAll={collapsesAll}
        onToggleAllDirectories={toggleAllDirectories}
      />
      {upload.canWriteFiles ? (
        <>
          <WorkspaceUploadInput ref={fileInputRef} onFilesPicked={handleFilesPicked} />
          <WorkspaceUploadInput ref={folderInputRef} directory onFilesPicked={handleFilesPicked} />
        </>
      ) : null}
      {dropTargetDirectory !== null ? (
        <div
          role="status"
          className="border-b border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground"
        >
          {dropTargetDirectory
            ? gt("Drop to upload into {folder}", { folder: dropTargetDirectory })
            : gt("Drop to upload into workspace root")}
        </div>
      ) : null}
      {upload.batch ? (
        <WorkspaceUploadProgressBanner
          batch={upload.batch}
          onCancel={upload.cancel}
          onRetry={upload.retryFailed}
          onDismiss={upload.dismiss}
        />
      ) : null}
      <WorkspaceUploadConflictDialog
        conflict={upload.batch?.pendingConflict ?? null}
        onResolve={upload.resolveConflict}
      />
      {error || pathSearch.error ? (
        <button
          type="button"
          onClick={handleRefresh}
          className="p-4 text-left text-xs leading-relaxed text-destructive"
        >
          {gt("{error} Click to retry.", { error: error ?? pathSearch.error })}
        </button>
      ) : null}
      {query.trim() && pathSearch.truncated && !pathSearch.isPending ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          <T>More matches available. Refine your search.</T>
        </div>
      ) : null}
      {(!ready || pathSearch.isPending) && (
        <div
          role="status"
          className={
            entries.length > 0 && !hasNoSearchMatches
              ? "sr-only"
              : "px-3 py-1 text-xs text-muted-foreground"
          }
        >
          <T>Loading files…</T>
        </div>
      )}
      {hasNoSearchMatches ? (
        ready && !isPending && !pathSearch.isPending && !error && !pathSearch.error ? (
          <div role="status" className="px-3 py-4 text-xs text-muted-foreground">
            <T>No matching files.</T>
          </div>
        ) : null
      ) : (
        <FileTree
          model={model}
          aria-label={gt("{projectName} files", { projectName })}
          className="min-h-0 flex-1 overflow-hidden"
          onClickCapture={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.altKey ||
              dragMention.isDragInProgress()
            ) {
              return;
            }
            // Pierre emits no change for its sole selected row; read before the click to avoid double opens.
            const selected = model.getSelectedPaths();
            const path = selected.length === 1 ? selected[0] : undefined;
            if (!path || entryKindsRef.current.get(path) !== "file") return;
            const clickedSelectedRow = event.nativeEvent
              .composedPath()
              .some(
                (node) =>
                  isHTMLElementOfAnyWindow(node) && node.getAttribute("data-item-path") === path,
              );
            if (!clickedSelectedRow) return;
            treeSelectionPathRef.current = path;
            onOpenFile(panelPath(path));
          }}
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
        />
      )}
    </div>
  );
}
