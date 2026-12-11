import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { m } from "~/i18n/messages";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import type { FileTreeDropResult } from "@pierre/trees";
import {
  AuthFilesystemWriteScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
  type ProjectEntry,
} from "@t3tools/contracts";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, FilePlusIcon, FolderPlusIcon } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type Ref,
  useEffect,
  useEffectEvent,
  useInsertionEffect,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { useFileContextMenu, type FileContextMenuAction } from "~/fileContextMenu";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import {
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";

import { joinHostPath } from "./filePath";
import { isMarkdownPreviewFile } from "./filePreviewMode";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import {
  baseNameOf,
  creationParentOf,
  dropMoves,
  joinWorkspacePath,
  outermostPaths,
  renameSelectionEnd,
  workspacePathOf,
} from "./fileTreeEntryActions";
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  onlyChildren,
  readExpandedDirectories,
  setAllDirectoriesExpanded,
  writeExpandedDirectories,
} from "./fileTreeExpansion";
import { buildFileTreePathUpdates, shouldRebuildFileTree } from "./fileTreePathReconciliation";
import { loadFileAncestors } from "./loadFileAncestors";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useFileDownload } from "./useFileDownload";
import { useProjectPathSearch } from "~/state/queries";
import { reserveFileMutation } from "./fileSaveSessions";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import type { FileTabMode } from "~/rightPanelStore";
import { isMacPlatform } from "~/lib/utils";
import { type PreviewAction, subscribePreviewAction } from "../preview/previewActionBus";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

interface FileBrowserPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  selectedPath: string | null;
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  onOpenFilePreview?: (relativePath: string) => void;
  /** Host-folder entries use absolute paths. Avoid full traversal: disable expand-all and search only
   * loaded folders. */
  hostFolder?: boolean;
  onRefreshSelectedFile?: () => void;
  /** Called after a file or folder moved on disk, so open tabs can follow it. */
  onEntryMoved?: (fromPath: string, toPath: string) => void;
  /** Called after a file or folder was deleted on disk, so its open tabs can close. */
  onEntryDeleted?: (path: string) => void;
  workspaceMutationId: string | null;
  answersPanelFind?: boolean;
}

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function RefreshFilesButton(props: { isPending: boolean; onRefresh: () => void }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Refresh workspace files`}
          onClick={props.onRefresh}
        />
      }
      label={props.isPending ? gt`Refreshing…` : gt`Refresh files`}
    >
      <RefreshIcon refreshing={props.isPending} />
    </SharedTooltipTrigger>
  );
}

function FileSearchField({
  ref,
  ...props
}: {
  ariaLabel: string;
  name: string;
  onClose: () => void;
  onValueChange: (value: string) => void;
  ref: Ref<HTMLInputElement>;
  value: string;
}) {
  const gt = useGT();
  return (
    <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        ref={ref}
        type="text"
        role="searchbox"
        name={props.name}
        size="sm"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder={gt`Search files`}
        data-workspace-focus-default
        spellCheck={false}
        onChange={(event) => props.onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          if (props.value || event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            if (props.value) props.onClose();
            return;
          }
          props.onClose();
          event.currentTarget.blur();
        }}
      />
    </InputGroup>
  );
}

type FileTreeModel = ReturnType<typeof useFileTree>["model"];

function rebuildTree(
  model: FileTreeModel,
  paths: readonly string[],
  expandedPaths: Iterable<string>,
  rebuildingTreeRef: { current: boolean },
) {
  // A reset keeps old search matches, so search closes first and recomputes afterwards.
  const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
  rebuildingTreeRef.current = true;
  try {
    if (activeSearch !== null) model.closeSearch();
    model.resetPaths(paths, { initialExpandedPaths: [...expandedPaths] });
    if (activeSearch !== null) model.setSearch(activeSearch);
  } finally {
    rebuildingTreeRef.current = false;
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "failure" in error &&
    error.failure === "already_exists"
  );
}

function buildTreeEntries(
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

// A symlink to its own parent lists itself as an only child without end.
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

// Names the row that holds the input for a new entry. The dot sorts it first in its folder.
const NEW_ENTRY_PLACEHOLDER_NAME = ".t3-new-entry";

type EntryMenuAction = "new-file" | "new-folder" | "rename" | "delete";

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onOpenFilePreview,
  onRefreshSelectedFile,
  onEntryMoved,
  onEntryDeleted,
  workspaceMutationId,
  hostFolder = false,
  answersPanelFind = false,
}: FileBrowserPanelProps) {
  const panelPath = (relativePath: string) =>
    hostFolder ? joinHostPath(cwd, relativePath) : relativePath;
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const composerRef = useComposerHandleContext();
  const fileContextMenu = useFileContextMenu(environmentId);
  const downloadFile = useFileDownload(environmentId);
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  // Host folders are not workspaces, and the server writes only inside known workspaces.
  const canEditEntries = !hostFolder && canWriteFiles;
  const canEditEntriesNow = useStableCallback(() => canEditEntries);
  const createEntry = useAtomCommand(projectEnvironment.createEntry, { reportFailure: false });
  const moveEntry = useAtomCommand(projectEnvironment.moveEntry, { reportFailure: false });
  const deleteEntry = useAtomCommand(projectEnvironment.deleteEntry, { reportFailure: false });
  // The placeholder row whose rename input names a new file or folder.
  const pendingCreateRef = useRef<{ treePath: string; kind: ProjectEntry["kind"] } | null>(null);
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
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);
  // Tree path of the revealed row. Folders restored or loaded later insert rows above it, so each
  // path update scrolls to it again until the user takes over the scroll position.
  const followedRevealRef = useRef<string | null>(null);

  // Shadow-DOM row rects are unreliable; capture the composed contextmenu event's viewport position.
  const contextMenuPointerRef = useRef<{
    x: number;
    y: number;
    at: number;
    source: ContextMenuSource;
  } | null>(null);

  const newEntryMenuItems = (): ContextMenuItem<EntryMenuAction>[] => [
    { id: "new-file", label: gt`New File…` },
    { id: "new-folder", label: gt`New Folder…` },
  ];
  const isEntryMenuAction = (id: string): id is EntryMenuAction =>
    id === "new-file" || id === "new-folder" || id === "rename" || id === "delete";
  // Pierre takes its handlers when it creates the tree, before the actions that use the tree exist.
  const treeEntryActions = useRef<{
    runMenuAction: (action: EntryMenuAction, treePath: string | null) => void;
    rename: (event: { readonly sourcePath: string; readonly destinationPath: string }) => void;
    renameError: (error: string) => void;
    drop: (drop: FileTreeDropResult) => void;
  } | null>(null);

  const showEntryContextMenu = useStableCallback(
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
      const api = readLocalApi();
      if (!api) {
        context.close();
        return;
      }
      const relativePath = item.path.replace(/\/$/, "");
      const mention = serializeComposerFileLink(panelPath(relativePath));
      const pointer = contextMenuPointerRef.current;
      const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
      const anchorRect = context.anchorElement.getBoundingClientRect();
      const position = pointerIsFresh
        ? { x: pointer.x, y: pointer.y }
        : { x: anchorRect.left, y: anchorRect.bottom };
      const fileTarget = {
        environmentId,
        filePath: relativePath,
        workspaceRoot: cwd,
        isDirectory: item.kind === "directory",
      };
      const fileMenuItems = fileContextMenu.buildItems(fileTarget);
      const canOpenPreview =
        onOpenFilePreview !== undefined &&
        entryKindsRef.current.get(relativePath) === "file" &&
        isMarkdownPreviewFile(relativePath);
      // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
      context.close({ restoreFocus: !pointerIsFresh });
      const fileItems: ContextMenuItem[] = [
        ...(canOpenPreview ? [{ id: "open-preview", label: gt`Open preview` }] : []),
        ...fileMenuItems,
        ...(downloadFile && item.kind !== "directory"
          ? [{ id: "download", label: gt({ context: "verb, saves a file" })`Download` }]
          : []),
        { id: "copy-path", label: gt`Copy path` },
        { id: "copy-mention", label: gt`Copy mention` },
        { id: "add-to-chat", label: gt`Add to chat` },
      ];
      void settlePromise(async () => {
        const clicked = await api.contextMenu.show(
          canEditEntries
            ? [
                ...newEntryMenuItems(),
                ...fileItems.map((entry, index) =>
                  index === 0 ? { ...entry, separatorBefore: true } : entry,
                ),
                { id: "rename", label: gt`Rename…`, separatorBefore: true },
                { id: "delete", label: gt`Delete`, destructive: true },
              ]
            : fileItems,
          position,
          pointerIsFresh ? pointer.source : undefined,
        );
        if (clicked === null) return;
        if (isEntryMenuAction(clicked)) {
          treeEntryActions.current?.runMenuAction(clicked, item.path);
          return;
        }
        // Open-with submenu ids are absent from the top-level item list.
        const isFileMenuAction =
          fileMenuItems.some((entry) => entry.id === clicked) || clicked.startsWith("editor:");
        if (isFileMenuAction) {
          await fileContextMenu.activate(clicked as FileContextMenuAction, fileTarget);
          return;
        }
        if (clicked === "open-preview") {
          onOpenFilePreview?.(panelPath(relativePath));
          return;
        }
        if (clicked === "download") {
          downloadFile?.(cwd, relativePath);
          return;
        }
        if (clicked === "copy-path" || clicked === "copy-mention") {
          const copyingPath = clicked === "copy-path";
          try {
            await writeTextToClipboard(copyingPath ? joinHostPath(cwd, relativePath) : mention);
          } catch (error) {
            toastManager.add({
              type: "error",
              title: copyingPath ? gt`Failed to copy path` : gt`Failed to copy mention`,
              description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
            });
          }
          return;
        }
        if (clicked === "add-to-chat") {
          const composer = composerRef?.current;
          if (!composer) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`Open a chat for this project and try again.`,
            });
            return;
          }
          const inserted = composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
          if (!inserted) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`The chat isn't ready to accept input right now.`,
            });
          }
        }
      }).then((result) => {
        if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
      });
    },
  );

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController(
    hostFolder ? { mentionPath: (path: string) => joinHostPath(cwd, path) } : {},
  );
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          showEntryContextMenu(item, context);
        },
      },
    },
    dragAndDrop: {
      canDrop: () => canEditEntriesNow(),
      onDropComplete: (drop) => treeEntryActions.current?.drop(drop),
      onDropError: (error) =>
        toastManager.add({ type: "error", title: gt`Couldn't move files`, description: error }),
    },
    renaming: {
      canRename: () => canEditEntriesNow(),
      onRename: (event) => treeEntryActions.current?.rename(event),
      onError: (error) => treeEntryActions.current?.renameError(error),
    },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      // Update drag selection even for reveals so subsequent drags cannot use stale paths.
      dragMention.handleSelectionChange(selectedPaths);
      if (syncingSelectionRef.current) return;
      if (dragMention.isDragInProgress()) {
        return;
      }
      const selectedPath = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (selectedPath && entryKindsRef.current.get(selectedPath) === "file") {
        treeSelectionPathRef.current = selectedPath;
        onOpenFile(panelPath(selectedPath), "preview");
      }
    },
    paths: [],
    renderRowDecoration: ({ item, row }) => {
      const path = item.path.replace(/\/$/, "");
      const open = row.kind === "directory" && row.isExpanded;
      // Pierre calls this for the rows it renders, which is the only sign of what is on screen.
      revalidateDirectory(open ? path : path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      return open && loadingDirectoriesRef.current.has(path)
        ? { icon: "t3-tree-icon-loading", title: gt`Loading…` }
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
  }, [loadingDirectories, model]);
  const search = useFileTreeSearch(model);
  // Pierre restores the unfiltered tree when a search has no matches.
  const hasNoSearchMatches = search.value.trim().length > 0 && search.matchingPaths.length === 0;
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, expandableDirectoryPaths),
  );
  const toggleAllDirectories = () => {
    const expanded = !(expandAll || allDirectoriesExpanded);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the panel find command, which fires while focus is anywhere in the right panel
  useEffect(() => {
    if (!answersPanelFind) return;
    return subscribePreviewAction(onPanelAction);
  }, [answersPanelFind]);
  const expandedPathsRef = useRef(new Set<string>());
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
        const restored = item?.isDirectory() && pendingExpandedPaths.delete(path);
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
        ]);
      }
    });
    loadExpanded();
    return model.subscribe(loadExpanded);
  }, [directoryEntries, directoryPaths, expansionRoot, load, model, pendingExpandedPaths]);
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
  const refreshDirectories = useStableCallback(() => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
    if (query.trim()) pathSearch.refresh();
  });
  const handleRefresh = () => {
    refreshDirectories();
    onRefreshSelectedFile?.();
  };
  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: refreshDirectories,
    resourceKey: `files:${environmentId}:${cwd}`,
  });

  /** `treePath` is the row the menu opened on, or null for the tree's empty space. */
  const runEntryMenuAction = (action: EntryMenuAction, treePath: string | null) => {
    if (action === "new-file" || action === "new-folder") {
      startCreatingEntry(action === "new-file" ? "file" : "directory", creationParentOf(treePath));
      return;
    }
    if (treePath === null) return;
    if (action === "rename") {
      model.startRenaming(treePath);
      return;
    }
    const selected = model.getSelectedPaths();
    void deleteEntries(selected.includes(treePath) ? selected : [treePath]);
  };

  const showEmptySpaceContextMenu = (event: ReactMouseEvent) => {
    const api = readLocalApi();
    const onRow = event.nativeEvent
      .composedPath()
      .some((node) => node instanceof HTMLElement && node.hasAttribute("data-item-path"));
    if (!api || !canEditEntries || onRow || event.defaultPrevented) return;
    event.preventDefault();
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(
        newEntryMenuItems(),
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      );
      if (clicked !== null) runEntryMenuAction(clicked, null);
    });
  };

  const entryFailureToast = (
    result: AtomCommandResult<unknown, unknown>,
    title: string,
    destinationPath: string,
  ) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description: isAlreadyExistsError(error)
        ? gt`A file or folder named "${{ name: baseNameOf(destinationPath) }}" already exists here.`
        : (thrownErrorMessage(error, m) ?? gt`An error occurred.`),
    });
  };

  /** Returns whether the mutation succeeded. */
  const settleEntryMutation = (
    result: AtomCommandResult<unknown, unknown>,
    title: string,
    destinationPath: string,
  ) => {
    if (result._tag === "Failure") {
      entryFailureToast(result, title, destinationPath);
      // The tree already shows the rename or move, so it goes back to what the folders list.
      previousTreePathsRef.current = treePaths;
      rebuildTree(model, treePaths, expandedPathsRef.current, rebuildingTreeRef);
    }
    refreshDirectories();
    return result._tag !== "Failure";
  };

  const reserveEntries = (...paths: string[]) => {
    const release = reserveFileMutation(
      paths.map((relativePath) => ({ environmentId, cwd, relativePath })),
    );
    if (!release) toastManager.add({ type: "error", title: gt`Saving…`, description: paths[0] });
    return release;
  };

  const moveTreeEntry = async (from: string, to: string, failureTitle: string) => {
    const release = reserveEntries(from, to);
    if (!release) {
      // Pierre applies its optimistic rename just after the callback returns.
      queueMicrotask(() =>
        rebuildTree(model, treePaths, expandedPathsRef.current, rebuildingTreeRef),
      );
      refreshDirectories();
      return false;
    }
    return moveEntry({
      environmentId,
      input: { cwd, relativePath: from, destinationPath: to },
    })
      .then((result) => {
        const moved = settleEntryMutation(result, failureTitle, to);
        if (moved) onEntryMoved?.(panelPath(from), panelPath(to));
        return moved;
      })
      .finally(release);
  };

  const queuedCreate = useRef<{
    kind: ProjectEntry["kind"];
    parentPath: string;
    controller: AbortController;
  } | null>(null);
  const showCreateInput = (kind: ProjectEntry["kind"], parentPath: string) => {
    // Pierre trims user input and skips unchanged names. A trailing space keeps
    // the temporary name distinct even if the user types ".t3-new-entry".
    let placeholder = joinWorkspacePath(parentPath, NEW_ENTRY_PLACEHOLDER_NAME + " ");
    for (let i = 1; model.getItem(placeholder); i++) {
      placeholder = joinWorkspacePath(parentPath, NEW_ENTRY_PLACEHOLDER_NAME + "-" + i + " ");
    }
    const treePath = kind === "directory" ? `${placeholder}/` : placeholder;

    model.add(treePath);
    pendingCreateRef.current = { treePath, kind };
    if (!model.startRenaming(treePath, { removeIfCanceled: true })) {
      pendingCreateRef.current = null;
      model.remove(treePath, { recursive: true });
    }
  };

  const startCreatingEntry = (kind: ProjectEntry["kind"], parentPath: string) => {
    if (!canEditEntries) return;
    queuedCreate.current?.controller.abort();
    queuedCreate.current = null;
    if (!query.trim()) {
      closeSearch();
      showCreateInput(kind, parentPath);
      return;
    }
    // A search result can be the only thing keeping the parent in the tree.
    // Load its real listing before closing search, then wait for reconciliation.
    const controller = new AbortController();
    queuedCreate.current = { kind, parentPath, controller };
    void loadFileAncestors(parentPath + "/", load, { signal: controller.signal }).then(() => {
      if (!controller.signal.aborted) closeSearch();
    });
  };

  const showQueuedInput = useEffectEvent(() => {
    const pending = queuedCreate.current;
    if (!pending || query !== "") return;
    queuedCreate.current = null;
    pending.controller.abort();
    if (!canEditEntries) return;
    if (pending.parentPath && entryKinds.get(pending.parentPath) !== "directory") {
      toastManager.add({
        type: "error",
        title: pending.kind === "directory" ? gt`Couldn't create folder` : gt`Couldn't create file`,
        description: pending.parentPath,
      });
      return;
    }
    showCreateInput(pending.kind, pending.parentPath);
  });

  const discardPendingCreate = () => {
    const pending = pendingCreateRef.current;
    pendingCreateRef.current = null;
    if (pending && model.getItem(pending.treePath)) {
      model.remove(pending.treePath, { recursive: true });
    }
  };

  const handleRename = (event: {
    readonly sourcePath: string;
    readonly destinationPath: string;
  }) => {
    const { sourcePath, destinationPath } = event;
    const pending = pendingCreateRef.current;
    const createdKind =
      pending !== null && workspacePathOf(pending.treePath) === sourcePath ? pending.kind : null;
    if (createdKind !== null) pendingCreateRef.current = null;
    void (async () => {
      if (createdKind === null) {
        await moveTreeEntry(
          sourcePath,
          destinationPath,
          gt`Couldn't rename "${{ name: baseNameOf(sourcePath) }}"`,
        );
        return;
      }
      const result = await createEntry({
        environmentId,
        input: { cwd, relativePath: destinationPath, kind: createdKind },
      });
      const created = settleEntryMutation(
        result,
        createdKind === "directory" ? gt`Couldn't create folder` : gt`Couldn't create file`,
        destinationPath,
      );
      if (created && createdKind === "file") onOpenFile(panelPath(destinationPath), "kept");
    })();
  };

  const handleRenameError = (error: string) => {
    const pending = pendingCreateRef.current;
    // Pierre keeps a placeholder whose name it refused; the toast explains why it is gone.
    discardPendingCreate();
    const title =
      pending === null
        ? gt`Couldn't rename`
        : pending.kind === "directory"
          ? gt`Couldn't create folder`
          : gt`Couldn't create file`;
    toastManager.add({ type: "error", title, description: error });
  };

  const handleDrop = (drop: FileTreeDropResult) => {
    const moves = dropMoves(drop.draggedPaths, drop.target);
    void (async () => {
      for (const move of moves) {
        const moved = await moveTreeEntry(
          move.from,
          move.to,
          gt`Couldn't move "${{ name: baseNameOf(move.from) }}"`,
        );
        if (!moved) return;
      }
    })();
  };

  const deleteEntries = async (treePathsToDelete: readonly string[]) => {
    const api = readLocalApi();
    const targets = outermostPaths(treePathsToDelete);
    const [first] = targets;
    if (!canEditEntries || !api || first === undefined) return;
    const message =
      targets.length === 1
        ? [
            gt`Delete "${{ name: baseNameOf(first) }}"?`,
            first.endsWith("/")
              ? gt`The folder and everything in it will be deleted permanently.`
              : gt`The file will be deleted permanently.`,
          ]
        : [
            gt`Delete ${{ count: targets.length }} items?`,
            gt`They will be deleted permanently, along with everything in them.`,
          ];
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(message.join("\n"), { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    for (const treePath of targets) {
      const relativePath = workspacePathOf(treePath);
      const release = reserveEntries(relativePath);
      if (!release) return;
      const deleted = await deleteEntry({
        environmentId,
        input: { cwd, relativePath, kind: treePath.endsWith("/") ? "directory" : "file" },
      })
        .then((result) => {
          const success = settleEntryMutation(
            result,
            gt`Couldn't delete "${{ name: baseNameOf(relativePath) }}"`,
            relativePath,
          );
          if (success) onEntryDeleted?.(panelPath(relativePath));
          return success;
        })
        .finally(release);
      if (!deleted) return;
    }
  };

  /** Where New File and New Folder put an entry when started from the toolbar. */
  const toolbarCreationParent = () => creationParentOf(model.getSelectedPaths().at(-1));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands this render's entry actions to the handlers Pierre took when it created the tree
  useInsertionEffect(() => {
    treeEntryActions.current = {
      runMenuAction: runEntryMenuAction,
      rename: handleRename,
      renameError: handleRenameError,
      drop: handleDrop,
    };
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
      rebuildTree(model, treePaths, expandedPathsRef.current, rebuildingTreeRef);
    } else if (updates.length > 0) {
      // Renames, moves and new entries reach the tree before the folder listings show them.
      const pendingUpdates = updates.filter((update) =>
        update.type === "add"
          ? model.getItem(update.path)?.getPath() !== update.path
          : update.type === "remove"
            ? model.getItem(update.path)?.getPath() === update.path
            : true,
      );
      if (pendingUpdates.length > 0) model.batch(pendingUpdates);
    }
    showQueuedInput();
    if (updates.length > 0 && followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" });
    }
  }, [ready, entryKinds, model, treePaths]);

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
  }, [entryKinds, model, selectedPath, selectedPathRevealId]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
      data-panel-find-responder={answersPanelFind ? "" : undefined}
      // Capture runs before the tree's shadow-internal row handler opens the menu.
      onContextMenuCapture={(event) => {
        contextMenuPointerRef.current = {
          x: event.clientX,
          y: event.clientY,
          at: event.timeStamp,
          source: contextMenuSourceOf(event),
        };
      }}
      // Capture dragstart before the tree selects the row so selection sees the drag flag.
      onDragStartCapture={(event) => dragMention.handleDragStart(event.nativeEvent)}
      onDragEnd={() => dragMention.handleDragEnd((path) => model.getItem(path)?.deselect())}
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      onFocusCapture={(event) => {
        const input = event.nativeEvent.composedPath()[0];
        if (!(input instanceof HTMLInputElement) || !input.hasAttribute("data-item-rename-input"))
          return;
        const creating =
          pendingCreateRef.current !== null &&
          model.getFocusedPath() === pendingCreateRef.current.treePath;
        const isFolder = model.getFocusedPath()?.endsWith("/") ?? false;
        // Pierre selects the whole name right after it focuses the input.
        queueMicrotask(() => {
          if (!input.isConnected) return;
          if (creating) {
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            return;
          }
          input.setSelectionRange(0, renameSelectionEnd(input.value, isFolder));
        });
      }}
      onKeyDown={(event) => {
        stopFollowingReveal();
        const isMac = isMacPlatform(navigator.platform);
        const row = event.nativeEvent.composedPath()[0];
        const rowPath = row instanceof HTMLElement ? row.getAttribute("data-item-path") : null;
        if (
          canEditEntries &&
          rowPath !== null &&
          (event.key === "Delete" || (isMac && event.metaKey && event.key === "Backspace"))
        ) {
          event.preventDefault();
          const selected = model.getSelectedPaths();
          void deleteEntries(selected.includes(rowPath) ? selected : [rowPath]);
          return;
        }
        const isModPressed = isMac ? event.metaKey : event.ctrlKey;
        if (!isModPressed || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f")
          return;
        event.preventDefault();
        focusSearch();
      }}
    >
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <RefreshFilesButton isPending={isPending} onRefresh={handleRefresh} />
        <FileSearchField
          ref={searchInputRef}
          name="project-files-search"
          ariaLabel={gt`Search ${{ projectName }} files`}
          value={query}
          onValueChange={handleSearchValueChange}
          onClose={closeSearch}
        />
        {canEditEntries ? (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`New file`}
                  onClick={() => startCreatingEntry("file", toolbarCreationParent())}
                />
              }
              label={gt`New file`}
            >
              <FilePlusIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`New folder`}
                  onClick={() => startCreatingEntry("directory", toolbarCreationParent())}
                />
              }
              label={gt`New folder`}
            >
              <FolderPlusIcon className="size-3.5" />
            </SharedTooltipTrigger>
          </>
        ) : null}
        {directoryPaths.length > 0 && !hostFolder ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={
                  expandAll || allDirectoriesExpanded
                    ? gt`Collapse all folders`
                    : gt`Expand all folders`
                }
                onClick={toggleAllDirectories}
              />
            }
            label={
              expandAll || allDirectoriesExpanded
                ? gt`Collapse all folders`
                : gt`Expand all folders`
            }
          >
            {allDirectoriesExpanded ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {error || pathSearch.error ? (
        <button
          type="button"
          onClick={handleRefresh}
          className="p-4 text-left text-xs leading-relaxed text-destructive"
        >
          {gt`${{ error: error ?? pathSearch.error }} Click to retry.`}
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
          aria-label={gt`${{ projectName }} files`}
          className="min-h-0 flex-1 overflow-hidden"
          onClickCapture={(event) => {
            if (
              event.defaultPrevented ||
              event.nativeEvent.composedPath()[0] instanceof HTMLInputElement ||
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
                  node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
              );
            if (!clickedSelectedRow) return;
            treeSelectionPathRef.current = path;
            onOpenFile(panelPath(path), event.detail >= 2 ? "kept" : "preview");
          }}
          onContextMenu={showEmptySpaceContextMenu}
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
        />
      )}
    </div>
  );
}
