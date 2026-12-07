import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { m } from "~/i18n/messages";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import {
  AuthTerminalOperateScope,
  type ContextMenuSource,
  type EnvironmentId,
  type ProjectEntry,
} from "@t3tools/contracts";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, PlusIcon } from "lucide-react";
import { type Ref, useEffect, useEffectEvent, useInsertionEffect, useRef, useState } from "react";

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

import { DeleteEntryDialog, type DeleteEntryTarget } from "./DeleteEntryDialog";
import { NewEntryRow, type NewEntryDraft } from "./NewEntryRow";
import { type FilePanelCommand, subscribeFilePanelCommands } from "./filePanelCommands";
import { type EntryNameError, validateEntryName } from "./fileEntryName";
import { joinHostPath } from "./filePath";
import { isMarkdownPreviewFile } from "./filePreviewMode";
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
import { loadFileAncestors } from "./loadFileAncestors";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useFileDownload } from "./useFileDownload";
import { type FileEntryKind, useFileEntryActions } from "./useFileEntryActions";
import { useProjectPathSearch } from "~/state/queries";
import { useEnvironmentScope } from "~/state/session";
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
  onEntryDeleted?: (relativePath: string) => void;
  onBeforeDelete?: (relativePath: string) => boolean | void | Promise<boolean | void>;
  onDeleteFailed?: (relativePath: string) => void;
  onOpenTerminalAtFolder?: (absolutePath: string) => void;
  workspaceMutationId: string | null;
  answersPanelFind?: boolean;
}

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function parentPathOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "" : path.slice(0, index);
}

/** Kept outside the component so the compiler does not treat the interaction clock as render work. */
function contextMenuAge(pointerAt: number): number {
  return performance.now() - pointerAt;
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

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onOpenFilePreview,
  onRefreshSelectedFile,
  onEntryDeleted,
  onBeforeDelete,
  onDeleteFailed,
  onOpenTerminalAtFolder,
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
  const entryActions = useFileEntryActions(environmentId);
  const [newEntry, setNewEntry] = useState<NewEntryDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteEntryTarget | null>(null);
  const selectAfterCreateRef = useRef<string | null>(null);
  const creatingEntryRef = useRef(false);
  const newEntryIdRef = useRef<number | null>(null);
  const newEntrySequenceRef = useRef(0);
  const canManageEntries = entryActions.canManage && !hostFolder;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canOpenTerminal = canOperateTerminal && onOpenTerminalAtFolder !== undefined;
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
  const [expandAll, setExpandAll] = useState(false);
  const pathSearch = useProjectPathSearch(
    { environmentId, cwd: hostFolder ? null : cwd, query: query.slice(0, 256) },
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

  const showEntryContextMenuRef = useRef<
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => void
  >(() => {});

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController(
    hostFolder ? { mentionPath: (path: string) => joinHostPath(cwd, path) } : {},
  );
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => showEntryContextMenuRef.current(item, context),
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
    onSearchChange: (value) => setQuery(value ?? ""),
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
    setQuery(value);
    if (value.trim().length === 0) {
      search.close();
      return;
    }
    search.setValue(value);
  };
  const refreshDirectories = () => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
  };
  const entryNameErrorText = (error: EntryNameError): string => {
    switch (error) {
      case "empty":
        return gt`Enter a name.`;
      case "dot":
        return gt`That name is reserved.`;
      case "separator":
        return gt`Use a name without slashes.`;
      case "too_long":
        return gt`That name is too long.`;
    }
  };
  const expandDirectory = (path: string) => {
    if (path.length === 0) return;
    const item = model.getItem(`${path}/`) ?? model.getItem(path);
    if (item && "expand" in item && !item.isExpanded()) item.expand();
  };
  function beginNewEntry(kind: FileEntryKind, parentPath: string) {
    if (!canManageEntries) return;
    expandDirectory(parentPath);
    if (query.trim()) closeSearch();
    newEntrySequenceRef.current += 1;
    newEntryIdRef.current = newEntrySequenceRef.current;
    setNewEntry({
      id: newEntrySequenceRef.current,
      kind,
      parentPath,
      value: "",
      error: null,
    });
  }
  const submitNewEntry = async () => {
    const draft = newEntry;
    if (draft === null || creatingEntryRef.current) return;
    creatingEntryRef.current = true;
    const validated = validateEntryName(draft.value);
    if (!validated.ok) {
      creatingEntryRef.current = false;
      setNewEntry({ ...draft, error: entryNameErrorText(validated.error) });
      return;
    }
    const relativePath =
      draft.parentPath.length === 0 ? validated.name : `${draft.parentPath}/${validated.name}`;
    if (entryKindsRef.current.has(relativePath)) {
      creatingEntryRef.current = false;
      setNewEntry({ ...draft, error: gt`That name already exists.` });
      return;
    }
    const outcome = await entryActions
      .createEntry({ cwd, relativePath, kind: draft.kind })
      .finally(() => {
        creatingEntryRef.current = false;
      });
    if (outcome === "created") refreshDirectories();
    if (newEntryIdRef.current !== draft.id) return;
    if (outcome === "exists") {
      setNewEntry({ ...draft, error: gt`That name already exists.` });
      return;
    }
    if (outcome !== "created") return;
    newEntryIdRef.current = null;
    setNewEntry(null);
    if (draft.kind === "file") {
      onOpenFile(panelPath(relativePath), "preview");
    } else {
      selectAfterCreateRef.current = relativePath;
    }
  };
  const deletePath = async (target: DeleteEntryTarget, permanent: boolean) => {
    const proceed = await onBeforeDelete?.(target.relativePath);
    if (proceed === false) return;
    const deleted = await entryActions.deleteEntry({
      cwd,
      relativePath: target.relativePath,
      permanent,
    });
    if (!deleted) {
      onDeleteFailed?.(target.relativePath);
      return;
    }
    toastManager.add({
      type: "success",
      title: permanent ? gt`Deleted permanently` : gt`Moved to Trash`,
      description: target.relativePath,
    });
    refreshDirectories();
    if (query.trim()) pathSearch.refresh();
    onEntryDeleted?.(target.relativePath);
  };
  function requestDelete(target: DeleteEntryTarget) {
    if (target.kind === "file" && entryActions.canTrash) {
      void deletePath(target, false);
      return;
    }
    setDeleteTarget(target);
  }
  const selectedFolderPath = () => {
    const paths = model.getSelectedPaths().map((path) => path.replace(/\/$/, ""));
    const path = paths.at(-1);
    if (path === undefined) return "";
    const kind = entryKindsRef.current.get(path);
    if (kind === "directory") return path;
    return kind === "file" ? parentPathOf(path) : "";
  };
  const showNewEntryMenu = (anchor: HTMLElement) => {
    const api = readLocalApi();
    if (!api) return;
    const rect = anchor.getBoundingClientRect();
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(
        [
          { id: "new-file", label: gt`New File`, icon: "pencil" },
          { id: "new-folder", label: gt`New Folder`, icon: "folder-plus" },
          ...(canOpenTerminal
            ? [{ id: "open-terminal", label: gt`Open in Terminal`, icon: "folder-tree" }]
            : []),
        ],
        { x: rect.left, y: rect.bottom },
      );
      if (clicked === "new-file") beginNewEntry("file", selectedFolderPath());
      if (clicked === "new-folder") beginNewEntry("directory", selectedFolderPath());
      if (clicked === "open-terminal") {
        const folder = selectedFolderPath();
        onOpenTerminalAtFolder?.(folder.length === 0 ? cwd : joinHostPath(cwd, folder));
      }
    }).then((result) => {
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  };
  const onFilePanelCommand = useEffectEvent((command: FilePanelCommand) => {
    switch (command) {
      case "new-file":
        beginNewEntry("file", selectedFolderPath());
        return;
      case "new-folder":
        beginNewEntry("directory", selectedFolderPath());
        return;
      case "delete": {
        const path = model.getSelectedPaths().at(-1)?.replace(/\/$/, "");
        const kind = path === undefined ? undefined : entryKindsRef.current.get(path);
        if (path !== undefined && kind !== undefined) requestDelete({ relativePath: path, kind });
        return;
      }
      case "open-terminal": {
        if (!canOpenTerminal) return;
        const folder = selectedFolderPath();
        onOpenTerminalAtFolder?.(folder.length === 0 ? cwd : joinHostPath(cwd, folder));
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to command-palette actions aimed at this panel
  useEffect(
    () =>
      subscribeFilePanelCommands(`${environmentId}:${cwd}`, (command) =>
        onFilePanelCommand(command),
      ),
    [cwd, environmentId],
  );

  const showEntryContextMenu = (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
    const api = readLocalApi();
    if (!api) {
      context.close();
      return;
    }
    const relativePath = item.path.replace(/\/$/, "");
    const mention = serializeComposerFileLink(panelPath(relativePath));
    const pointer = contextMenuPointerRef.current;
    const pointerIsFresh = pointer !== null && contextMenuAge(pointer.at) < 1000;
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
    const managementItems = [
      ...(canManageEntries
        ? [
            { id: "new-file", label: gt`New File`, icon: "pencil" },
            { id: "new-folder", label: gt`New Folder`, icon: "folder-plus" },
          ]
        : []),
      ...(item.kind === "directory" && canOpenTerminal
        ? [{ id: "open-terminal", label: gt`Open in Terminal`, icon: "folder-tree" }]
        : []),
      ...(canManageEntries
        ? [
            {
              id: "delete-entry",
              label: gt`Delete`,
              icon: "trash",
              destructive: true,
              separatorBefore: true,
            },
          ]
        : []),
    ];
    const canOpenPreview =
      onOpenFilePreview !== undefined &&
      entryKindsRef.current.get(relativePath) === "file" &&
      isMarkdownPreviewFile(relativePath);
    // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
    context.close({ restoreFocus: !pointerIsFresh });
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(
        [
          ...managementItems,
          ...(canOpenPreview ? [{ id: "open-preview", label: gt`Open preview` }] : []),
          ...fileMenuItems,
          ...(downloadFile && item.kind !== "directory"
            ? [{ id: "download", label: gt({ context: "verb, saves a file" })`Download` }]
            : []),
          { id: "copy-path", label: gt`Copy path` },
          { id: "copy-mention", label: gt`Copy mention` },
          { id: "add-to-chat", label: gt`Add to chat` },
        ],
        position,
        pointerIsFresh ? pointer.source : undefined,
      );
      if (clicked === null) return;
      if (clicked === "new-file") {
        beginNewEntry(
          "file",
          item.kind === "directory" ? relativePath : parentPathOf(relativePath),
        );
        return;
      }
      if (clicked === "new-folder") {
        beginNewEntry(
          "directory",
          item.kind === "directory" ? relativePath : parentPathOf(relativePath),
        );
        return;
      }
      if (clicked === "delete-entry") {
        requestDelete({ relativePath, kind: item.kind });
        return;
      }
      if (clicked === "open-terminal") {
        onOpenTerminalAtFolder?.(relativePath.length === 0 ? cwd : joinHostPath(cwd, relativePath));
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
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the tree's context-menu handler pointing at this render's panel closures
  useInsertionEffect(() => {
    showEntryContextMenuRef.current = showEntryContextMenu;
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
    } else {
      const updates = buildFileTreePathUpdates(previousTreePaths, treePaths);
      if (shouldRebuildFileTree(previousTreePaths, treePaths, updates)) {
        // A reset keeps old search matches, so search closes first and recomputes afterwards.
        const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
        if (activeSearch !== null) model.closeSearch();
        model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] });
        if (activeSearch !== null) model.setSearch(activeSearch);
      } else if (updates.length > 0) {
        model.batch(updates);
      } else {
        return;
      }
    }
    const created = selectAfterCreateRef.current;
    if (created !== null && entryKinds.get(created) === "directory") {
      const createdTreePath = `${created}/`;
      const createdItem = model.getItem(createdTreePath);
      if (createdItem) {
        createdItem.select();
        model.scrollToPath(createdTreePath, { focus: true, offset: "center" });
        selectAfterCreateRef.current = null;
      }
    }
    if (followedRevealRef.current !== null) {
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
        const overRow = event.nativeEvent
          .composedPath()
          .some((node) => node instanceof HTMLElement && node.hasAttribute("data-item-path"));
        const inEditable = event.nativeEvent
          .composedPath()
          .some(
            (node) =>
              node instanceof HTMLElement &&
              (node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.isContentEditable),
          );
        if (overRow || inEditable || !canManageEntries) return;
        const api = readLocalApi();
        if (!api) return;
        event.preventDefault();
        event.stopPropagation();
        void settlePromise(async () => {
          const clicked = await api.contextMenu.show(
            [
              { id: "new-file", label: gt`New File`, icon: "pencil" },
              { id: "new-folder", label: gt`New Folder`, icon: "folder-plus" },
            ],
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event.nativeEvent),
          );
          if (clicked === "new-file") beginNewEntry("file", "");
          if (clicked === "new-folder") beginNewEntry("directory", "");
        }).then((result) => {
          if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
        });
      }}
      // Capture dragstart before the tree selects the row so selection sees the drag flag.
      onDragStartCapture={(event) => dragMention.handleDragStart(event.nativeEvent)}
      onDragEnd={() => dragMention.handleDragEnd((path) => model.getItem(path)?.deselect())}
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      onKeyDown={(event) => {
        stopFollowingReveal();
        const isModPressed = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
        const target = event.target;
        const inField =
          target instanceof HTMLElement &&
          target.closest("input, textarea, [contenteditable='true']") !== null;
        if (
          !inField &&
          canManageEntries &&
          isModPressed &&
          event.altKey &&
          event.key.toLowerCase() === "n"
        ) {
          event.preventDefault();
          beginNewEntry(event.shiftKey ? "directory" : "file", selectedFolderPath());
          return;
        }
        if (
          !inField &&
          canManageEntries &&
          !isModPressed &&
          !event.altKey &&
          (event.key === "Delete" ||
            (isMacPlatform(navigator.platform) && event.key === "Backspace"))
        ) {
          const path = model.getSelectedPaths().at(-1)?.replace(/\/$/, "");
          const kind = path === undefined ? undefined : entryKindsRef.current.get(path);
          if (path !== undefined && kind !== undefined) {
            event.preventDefault();
            requestDelete({ relativePath: path, kind });
          }
          return;
        }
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
        {canManageEntries ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={gt`New file or folder`}
                onClick={(event) => showNewEntryMenu(event.currentTarget)}
              />
            }
            label={gt`New file or folder`}
          >
            <PlusIcon className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        <RefreshFilesButton isPending={isPending} onRefresh={handleRefresh} />
        <FileSearchField
          ref={searchInputRef}
          name="project-files-search"
          ariaLabel={gt`Search ${{ projectName }} files`}
          value={search.value}
          onValueChange={handleSearchValueChange}
          onClose={closeSearch}
        />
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
      {newEntry ? (
        <NewEntryRow
          draft={newEntry}
          projectName={projectName}
          onValueChange={(value) =>
            setNewEntry((draft) => (draft === null ? null : { ...draft, value, error: null }))
          }
          onSubmit={() => void submitNewEntry()}
          onCancel={() => {
            newEntryIdRef.current = null;
            setNewEntry(null);
          }}
        />
      ) : null}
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
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
        />
      )}
      <DeleteEntryDialog
        target={deleteTarget}
        canTrash={entryActions.canTrash}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={(permanent) => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target !== null) void deletePath(target, permanent);
        }}
      />
    </div>
  );
}
