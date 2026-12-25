import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { msg } from "gt-i18n";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectEntry, ProjectListEntriesResult } from "@t3tools/contracts/project";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { fileBasename, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import {
  ancestorDirectories,
  buildFileTree,
  flattenFileTree,
  removedDirectoryBranches,
  type FileTreeNode,
} from "./fileTree.logic.ts";
import { useThreadWorkspace } from "./threadWorkspace.ts";

const SEARCH_LIMIT = 200;

type Rows = {
  entry: {
    readonly node: FileTreeNode;
    readonly depth: number;
    readonly expanded: boolean;
    readonly loading: boolean;
    readonly selected: boolean;
  };
  note: { readonly text: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

interface FileTreeHandlers {
  readonly onToggleDirectory: (path: string, expand: boolean) => void;
  readonly onOpenFile: (path: string) => void;
}

const FileTreeHandlersContext = createContext<FileTreeHandlers>({
  onToggleDirectory: () => {},
  onOpenFile: () => {},
});

function EntryRow(props: Rows["entry"]) {
  const theme = useTheme();
  const handlers = useContext(FileTreeHandlersContext);
  const { node, depth, expanded, loading, selected } = props;
  const directory = node.kind === "directory";
  return (
    <View layout={{ paddingHorizontal: 8 }}>
      <Pressable
        onPress={() => {
          if (directory) {
            handlers.onToggleDirectory(node.path, !expanded);
          } else {
            handlers.onOpenFile(node.path);
          }
        }}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: Platform.OS === "android" ? 48 : 46,
          paddingLeft: 8 + depth * 18,
          paddingRight: 8,
        }}
        style={{
          background: selected ? theme.splitSelection : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        {directory ? (
          <Icon
            name={expanded ? "chevron.down" : "chevron.right"}
            size={12}
            color={theme.iconMuted}
          />
        ) : (
          <View layout={{ width: 12 }} />
        )}
        <Icon
          name={directory ? "folder" : fileIconName(node.path)}
          size={17}
          color={theme.iconSubtle}
        />
        <Text
          fontSize={14}
          fontWeight={selected ? "bold" : "medium"}
          color={selected ? theme.foreground : node.ignored ? theme.tertiary : theme.secondary}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={{ flex: 1 }}
        >
          {node.name}
        </Text>
        {directory && expanded && loading ? (
          <ActivityIndicator layout={{ width: 16, height: 16 }} />
        ) : null}
      </Pressable>
    </View>
  );
}

function Note(props: Rows["note"]) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 12 }}
    >
      {props.text}
    </Text>
  );
}

const renderers: ListRenderers<Rows> = {
  entry: ({ item }) => <EntryRow {...item.data} />,
  note: ({ item }) => <Note {...item.data} />,
  message: ({ item }) => <ListMessage {...item.data} />,
};

/**
 * apps/mobile's thread Files browser: inline expandable workspace tree with leading directory
 * chevrons, folders first, and live workspace-wide search. Reading needs the session's file access.
 */
export function ThreadFilesScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadFiles"];
  return (
    <ThreadFilesBrowser
      environmentId={params.environmentId}
      threadId={params.threadId}
      initialDirectory={params.directory ?? ""}
      onOpenFile={(path) =>
        navigation.push("ThreadFile", {
          environmentId: params.environmentId,
          threadId: params.threadId,
          path,
        })
      }
    />
  );
}

/**
 * Thread Files browser rendered inside the native Inspector (3rd Split column on wide screens or
 * bottom sheet on compact/Duo unfolded portrait). Keeps directory expansion state inline.
 */
export function ThreadFilesInspectorPane(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialDirectory?: string;
  readonly selectedPath?: string | null;
  readonly onSelectFile: (path: string) => void;
}) {
  const inspectorPane = useInspectorPane();
  return (
    <ThreadFilesBrowser
      environmentId={props.environmentId}
      threadId={props.threadId}
      initialDirectory={props.initialDirectory ?? ""}
      selectedPath={props.selectedPath ? projectEntryPath(props.selectedPath) : null}
      onOpenFile={(path) => {
        if (inspectorPane?.presentedInSheet) {
          inspectorPane.closeAndRun(() => props.onSelectFile(path));
        } else {
          props.onSelectFile(path);
        }
      }}
    />
  );
}

/** A folder a file link names, in the workspace or not, browsed as its own root like apps/mobile. */
export function ThreadFolderBrowser(props: {
  readonly threadRef: ScopedThreadRef;
  readonly folder: string;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (
    <ThreadFilesBrowser
      environmentId={props.threadRef.environmentId}
      threadId={props.threadRef.threadId}
      folder={props.folder}
      initialDirectory=""
      onOpenFile={(path) =>
        navigation.push("ThreadFile", {
          ...props.threadRef,
          path: resolveWorkspaceFilePath(path, props.folder),
        })
      }
    />
  );
}

function initialExpandedSet(
  initialDirectory: string,
  selectedPath: string | null | undefined,
): ReadonlySet<string> {
  const expanded = new Set<string>();
  for (const dir of ancestorDirectories(selectedPath)) expanded.add(dir);
  if (initialDirectory !== "") {
    for (const dir of ancestorDirectories(`${initialDirectory}/_`)) expanded.add(dir);
  }
  return expanded;
}

function ThreadFilesBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** An absolute folder to browse instead of the thread's workspace. */
  readonly folder?: string;
  readonly initialDirectory: string;
  readonly selectedPath?: string | null;
  readonly onOpenFile: (path: string) => void;
}) {
  const theme = useTheme();
  const inspectorPane = useInspectorPane();
  const insets = useSafeArea("left", "right");
  const listBottomPadding = useListBottomPadding(16);
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: props.environmentId,
    threadId: props.threadId,
  }));
  const workspace = useThreadWorkspace(threadRef);
  const cwd = props.folder ?? workspace.cwd;
  const projectName = props.folder ?? workspace.projectName;
  const m = useMessages();
  const access = useFilesystemReadAccess(props.environmentId);
  const [query, setQuery] = useState("");
  const search = query.trim().slice(0, 256);
  const readable = access.canReadFiles ? cwd : null;
  const workspaceKey = `${props.environmentId}:${readable ?? ""}`;

  const rootAtom =
    readable === null
      ? null
      : projectEnvironment.listEntries({
          environmentId: props.environmentId,
          input: { cwd: readable, directoryPath: "" },
        });
  const rootResult = useOptionalAtomValue(rootAtom);
  const rootListing = rootResult?._tag === "Success" ? rootResult : null;

  const [treeState, setTreeState] = useState(() => ({
    workspaceKey,
    rootTimestamp: rootListing?.timestamp,
    revealedSelectedPath: props.selectedPath ?? null,
    expandedPaths: initialExpandedSet(props.initialDirectory, props.selectedPath),
    directoryEntries: new Map<string, ReadonlyArray<ProjectEntry>>() as ReadonlyMap<
      string,
      ReadonlyArray<ProjectEntry>
    >,
    loadingDirectories: new Set<string>() as ReadonlySet<string>,
  }));

  // A cached listing may predate a selected search result. Only a fresh listing can rule it out.
  function pruneMissingDirectories(
    current: typeof treeState,
    directory: string,
    listing: ProjectListEntriesResult,
  ) {
    const removed = removedDirectoryBranches(
      [...current.directoryEntries.keys(), ...current.expandedPaths, ...current.loadingDirectories],
      directory,
      listing,
    );
    if (removed.size === 0) return current;
    return {
      ...current,
      directoryEntries: new Map(
        [...current.directoryEntries].filter(([path]) => !removed.has(path)),
      ),
      expandedPaths: new Set([...current.expandedPaths].filter((path) => !removed.has(path))),
      loadingDirectories: new Set(
        [...current.loadingDirectories].filter((path) => !removed.has(path)),
      ),
    };
  }

  if (treeState.workspaceKey !== workspaceKey) {
    setTreeState({
      workspaceKey,
      rootTimestamp: rootListing?.timestamp,
      revealedSelectedPath: props.selectedPath ?? null,
      expandedPaths: initialExpandedSet(props.initialDirectory, props.selectedPath),
      directoryEntries: new Map(),
      loadingDirectories: new Set(),
    });
  } else if (rootListing && treeState.rootTimestamp !== rootListing.timestamp) {
    setTreeState({
      ...pruneMissingDirectories(treeState, "", rootListing.value),
      rootTimestamp: rootListing.timestamp,
    });
  } else if (treeState.revealedSelectedPath !== (props.selectedPath ?? null)) {
    const ancestors = ancestorDirectories(props.selectedPath);
    const nextExpanded = new Set(treeState.expandedPaths);
    for (const dir of ancestors) nextExpanded.add(dir);
    setTreeState({
      ...treeState,
      revealedSelectedPath: props.selectedPath ?? null,
      expandedPaths: nextExpanded,
    });
  }
  const { expandedPaths, directoryEntries, loadingDirectories } = treeState;
  const loadedDirsRef = useRef<Set<string>>(new Set());
  const pendingDirsRef = useRef<Map<string, AbortController>>(new Map());
  const activeWorkspaceRef = useRef(workspaceKey);

  // Abort pending listings and clear loaded-dir cache when workspace changes or unmounts.
  useEffect(() => {
    activeWorkspaceRef.current = workspaceKey;
    const loaded = loadedDirsRef.current;
    const pending = pendingDirsRef.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
      loaded.clear();
    };
  }, [workspaceKey]);

  const loadDirectory = (directoryPath: string, force = false) => {
    if (readable === null || directoryPath === "") return;
    if (!force && directoryEntries.has(directoryPath)) return;
    if (pendingDirsRef.current.has(directoryPath)) return;

    const controller = new AbortController();
    pendingDirsRef.current.set(directoryPath, controller);
    setTreeState((current) => {
      const loading = new Set(current.loadingDirectories);
      loading.add(directoryPath);
      return { ...current, loadingDirectories: loading };
    });

    const atom = projectEnvironment.listEntries({
      environmentId: props.environmentId,
      input: { cwd: readable, directoryPath },
    });
    // A recreated folder can still have a query in flight for its old contents.
    if (force || loadedDirsRef.current.delete(directoryPath)) {
      appAtomRegistry.refresh(atom);
    } else if (appAtomRegistry.getNodes().has(atom.initialValueTarget ?? atom)) {
      // Reading a cold atom starts the request, so only inspect an existing listing.
      const cached = appAtomRegistry.get(atom);
      if (cached._tag === "Failure" && !cached.waiting) appAtomRegistry.refresh(atom);
    }

    void executeAtomQuery(appAtomRegistry, atom, {
      signal: controller.signal,
      reportFailure: false,
      reportDefect: false,
    }).then((res) => {
      if (controller.signal.aborted || activeWorkspaceRef.current !== workspaceKey) return;
      pendingDirsRef.current.delete(directoryPath);
      if (res._tag === "Success") {
        loadedDirsRef.current.add(directoryPath);
      }
      setTreeState((current) => {
        const loading = new Set(current.loadingDirectories);
        if (!loading.delete(directoryPath)) return current;
        if (res._tag !== "Success") {
          const next = { ...current, loadingDirectories: loading };
          if (current.directoryEntries.has(directoryPath)) return next;
          const expandedPaths = new Set(current.expandedPaths);
          expandedPaths.delete(directoryPath);
          return { ...next, expandedPaths };
        }
        const entries = new Map(current.directoryEntries);
        entries.set(directoryPath, res.value.entries);
        const next = { ...current, directoryEntries: entries, loadingDirectories: loading };
        return force ? pruneMissingDirectories(next, directoryPath, res.value) : next;
      });
    });
  };

  // A removed directory can still have a listing in flight.
  useEffect(() => {
    for (const [path, controller] of pendingDirsRef.current) {
      if (!loadingDirectories.has(path)) {
        loadedDirsRef.current.add(path);
        controller.abort();
        pendingDirsRef.current.delete(path);
      }
    }
    for (const dir of expandedPaths) {
      loadDirectory(dir);
    }
  });

  const searchAtom =
    readable === null || search === ""
      ? null
      : projectEnvironment.searchEntries({
          environmentId: props.environmentId,
          input: { cwd: readable, query: search, limit: SEARCH_LIMIT },
        });
  const searchResult = useOptionalAtomValue(searchAtom);
  const [rows] = useState(
    () =>
      new ListDataSource<Rows>({
        // Everything EntryRow reads, since each publish rebuilds the nodes.
        isContentEqualByType: {
          entry: (left, right) =>
            left.data.node.path === right.data.node.path &&
            left.data.node.name === right.data.node.name &&
            left.data.node.kind === right.data.node.kind &&
            left.data.node.ignored === right.data.node.ignored &&
            left.data.depth === right.data.depth &&
            left.data.expanded === right.data.expanded &&
            left.data.loading === right.data.loading &&
            left.data.selected === right.data.selected,
        },
      }),
  );

  const handlers: FileTreeHandlers = {
    onToggleDirectory: (path, expand) => {
      if (expand) loadDirectory(path);
      setTreeState((current) => {
        const next = new Set(current.expandedPaths);
        if (expand) next.add(path);
        else next.delete(path);
        return { ...current, expandedPaths: next };
      });
    },
    onOpenFile: (path) => props.onOpenFile(projectPanelPath(path)),
  };
  const handlersRef = useRef(handlers);
  useLayoutEffect(() => {
    handlersRef.current = handlers;
  });
  const [rowHandlers] = useState<FileTreeHandlers>(() => ({
    onToggleDirectory: (path, expand) => handlersRef.current.onToggleDirectory(path, expand),
    onOpenFile: (path) => handlersRef.current.onOpenFile(path),
  }));

  // The native List owns its rows outside React.
  useEffect(() => {
    const message = (icon: string, title: string, detail = ""): ListItem<Rows> => ({
      type: "message",
      key: "message",
      data: { icon, title, detail },
    });
    if (!access.canReadFiles) {
      rows.replaceData([
        access.isPending
          ? message("ellipsis", m(msg("Checking file access...")))
          : message(
              "lock",
              m(msg("Files unavailable")),
              access.error ?? m(msg("This connection cannot read host files.")),
            ),
      ]);
      return;
    }
    if (cwd === null) {
      rows.replaceData([
        message(
          "folder",
          m(msg("Files unavailable")),
          m(msg("This thread does not have an active workspace path.")),
        ),
      ]);
      return;
    }

    const activeResult = search !== "" ? searchResult : rootResult;
    if (activeResult === null || activeResult._tag === "Initial") {
      rows.replaceData([
        message("ellipsis", search === "" ? m(msg("Loading files…")) : m(msg("Searching files…"))),
      ]);
      return;
    }

    const activeValue = AsyncResult.getOrElse(activeResult, () => null);
    if (activeValue === null) {
      rows.replaceData([
        message(
          "exclamationmark.triangle",
          m(msg("Couldn't load files")),
          activeResult._tag === "Failure" ? formatQueryError(activeResult.cause) : "",
        ),
      ]);
      return;
    }

    const merged = new Map<string, ProjectEntry>();
    if (search !== "") {
      for (const entry of activeValue.entries) merged.set(entry.path, entry);
    } else {
      for (const entry of activeValue.entries) merged.set(entry.path, entry);
      for (const entries of directoryEntries.values()) {
        for (const entry of entries) merged.set(entry.path, entry);
      }
    }

    const tree = buildFileTree([...merged.values()]);
    const searchResultPaths =
      search !== "" ? new Set(activeValue.entries.map((entry) => entry.path)) : null;
    const visibleNodes = flattenFileTree({
      nodes: tree,
      expanded: expandedPaths,
      searchResultPaths,
    });

    const items: Array<ListItem<Rows>> = visibleNodes.map(({ node, depth }) => ({
      type: "entry",
      key: node.path,
      data: {
        node,
        depth,
        expanded: search !== "" ? node.kind === "directory" : expandedPaths.has(node.path),
        loading: loadingDirectories.has(node.path),
        selected: node.kind === "file" && node.path === props.selectedPath,
      },
    }));

    if (items.length === 0) {
      items.push(
        search === ""
          ? message("folder", m(msg("This folder is empty")))
          : message("magnifyingglass", m(msg("No matching files"))),
      );
    }
    if (activeValue.truncated) {
      items.push({
        type: "note",
        key: "truncated",
        data: {
          text:
            search === ""
              ? m(msg("This folder has more entries than can be listed."))
              : m(msg("Showing the first matches. Refine the search to narrow them.")),
        },
      });
    }
    rows.replaceData(items);
  }, [
    access.canReadFiles,
    access.isPending,
    access.error,
    cwd,
    rootResult,
    searchResult,
    search,
    directoryEntries,
    expandedPaths,
    loadingDirectories,
    rows,
    m,
    props.selectedPath,
  ]);

  const refresh = () => {
    if (rootAtom !== null) appAtomRegistry.refresh(rootAtom);
    if (searchAtom !== null) appAtomRegistry.refresh(searchAtom);
    for (const dir of expandedPaths) loadDirectory(dir, true);
  };

  const titleFolder = props.folder ?? props.initialDirectory;
  const title =
    titleFolder !== "" && inspectorPane === null
      ? fileBasename(titleFolder)
      : m(msg({ context: "screen title, workspace files" })`Files`);
  const subtitle =
    props.initialDirectory !== "" && inspectorPane === null
      ? `${projectName} · ${props.initialDirectory}`
      : projectName;

  return (
    <FileTreeHandlersContext.Provider value={rowHandlers}>
      <View
        layout={{ flex: 1 }}
        style={{ background: inspectorPane !== null ? theme.sheet : theme.screen }}
      >
        <NavigationBar
          title={{ text: title, subtitle }}
          search={{ placeholder: m(msg("Search files")), onChange: setQuery, debounceMs: 200 }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={Platform.OS === "android" ? 48 : 46}
          contentPadding={{
            left: insets.left,
            right: insets.right,
            top: 8,
            // Android screens draw under the navigation bar; iOS lists inset themselves.
            bottom: listBottomPadding,
          }}
          refreshControl={{ refreshing: false, onRefresh: refresh }}
          layout={{ flex: 1 }}
        />
      </View>
    </FileTreeHandlersContext.Provider>
  );
}
