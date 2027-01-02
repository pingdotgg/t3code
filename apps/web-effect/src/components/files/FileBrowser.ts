import { resolveEventKeys } from "@t3tools/shared/keybindings";
import { editorDisplayName } from "@t3tools/client-runtime/contract-labels";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FORCED_COLORS_SELECTED } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { EditorId, FileManagerRevealKind } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FilesApi from "../../services/FilesApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";
import { storedJson, storedSessionJson } from "../../lib/storage.ts";
import { CopyText } from "../panel/clipboard.ts";
import {
  DOWNLOAD_TOAST,
  downloadFailedToast,
  downloadToast,
  DownloadWorkspaceFile,
  isMarkdownPath,
  OpenFileInEditor,
  workspaceHostPath,
} from "./fileActions.ts";
import * as Toast from "../../ui/Toast.ts";
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderTree,
  Pencil,
  RefreshCw,
} from "lucide";

import {
  Empty,
  LucideIcon,
  Menu,
  PlainButton,
  Spinner,
  VirtualList as VirtualListUi,
} from "../../ui/index.ts";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { LiveClientHostEnvironment } from "./remoteOpen.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ListDirectory } from "../../queries/ListDirectory.ts";
import { SearchEntries } from "../../queries/SearchEntries.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import {
  CopyFile,
  CopyFileOutcome,
  copyFileOutcomeToast,
  copyFileStartedToast,
} from "../../lib/copyFile.ts";
import { DesktopCopyFile } from "../../lib/desktop.ts";

/** What apps/web's composer accepts as a dropped file mention. */
export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export const FileBrowserProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  projectName: Schema.String,
  /** The file shown in the panel's active file tab, highlighted in the tree. */
  selectedPath: Schema.String,
  editor: EditorId,
  /**
   * Reveals `path` again, even when it is already `selectedPath`: each new `seq` clears the
   * search, opens the path's folders, and selects, focuses and scrolls to its row.
   */
  revealRequest: Schema.optional(
    Schema.NullOr(Schema.Struct({ seq: Schema.Number, path: Schema.String })),
  ),
  /** Shows "Open preview" on markdown files, which emits `RequestedOpenPreview`. */
  canOpenPreview: Schema.optional(Schema.Boolean),
});
export type FileBrowserProps = typeof FileBrowserProps.Type;

const RowMenu = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  x: Schema.Number,
  y: Schema.Number,
});

export const FileBrowserModel = Schema.Struct({
  /** Open folders; each one's listing is a `ListDirectory` entry. */
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  search: Schema.String,
  /** The search was emptied and hasn't answered since: its last matches belong to another search. */
  searchCleared: Schema.Boolean,
  menu: Schema.NullOr(RowMenu),
  openWithOpen: Schema.Boolean,
  /** What the server can open files with; empty until its config arrives. */
  editors: Schema.Array(EditorId),
  revealKind: Schema.NullOr(FileManagerRevealKind),
  notice: Schema.NullOr(Schema.String),
  /** The keyboard cursor: the row that holds the tree's single tab stop. */
  focusedPath: Schema.String,
  /** The row the list scrolls to, and a counter that asks again (focus moves and reveals). */
  scrollPath: Schema.String,
  scrollRequest: Schema.Number,
  /** The selected file waiting for its folders to load before it scrolls into view. */
  revealPending: Schema.String,
  /** Selected rows; a drag carries all of them when it starts on one. */
  selection: Schema.Array(Schema.String),
  /** Where a shift-click range starts. */
  selectionAnchor: Schema.String,
  /** A file this tree opened: its reveal is skipped, so a click keeps the search. */
  openedFromTree: Schema.String,
  /** When a row of the tree this one replaced opened the selected file; 0 for none. */
  openedAt: Schema.Number,
  /** How far the tree is scrolled, once a scroll settles. */
  offset: Schema.Number,
  /** Where a tree opened from another one's row starts scrolled; 0 at the top. */
  restoredOffset: Schema.Number,
  /** "Expand all" stays on, opening folders as they load, until a folder closes. */
  expandAll: Schema.Boolean,
  /**
   * Folders just opened and not listed yet, with how many only-child folders may open below each,
   * as Pierre's flattened rows do in apps/web.
   */
  opening: Schema.Record(Schema.String, Schema.Number),
  tooltip: OpenTooltip,
  /** Downloads still reading; one past a short wait shows the progress toast. */
  downloads: Schema.Number,
});
export type FileBrowserModel = typeof FileBrowserModel.Type;

export const FileBrowserMessage = UiSchema.TaggedEnum({
  /** Folders whose listing just arrived, and expanded folders that could not be read. */
  ChangedListings: { listed: Schema.Array(Schema.String), failed: Schema.Array(Schema.String) },
  PressedRefresh: {},
  /** `explicit` for a parent's `revealRequest`, which reveals even a file this tree opened. */
  RequestedReveal: { path: Schema.String, explicit: Schema.Boolean },
  PressedRow: {
    path: Schema.String,
    kind: Schema.Literals(["file", "directory"]),
    /** Ctrl or Cmd: adds or removes the row from the selection. */
    toggle: Schema.Boolean,
    /** Shift: selects the rows from the anchor to this one. */
    range: Schema.Boolean,
  },
  /** A file row's press, `at` epoch milliseconds on Effect's clock. */
  StampedFilePress: { path: Schema.String, offset: Schema.Number, at: Schema.Number },
  DoubleClickedFile: { path: Schema.String },
  /** A double click on the tree outside any row. */
  DoubleClickedTree: {},
  /** That double click, `at` epoch milliseconds on Effect's clock. */
  StampedTreeDoubleClick: { at: Schema.Number },
  ScrolledTree: { offset: Schema.Number },
  ToggledAllFolders: {},
  UpdatedSearch: { value: Schema.String },
  AnsweredSearch: {},
  PressedEscapeInSearch: { repeat: Schema.Boolean },
  FailedDownload: { message: Schema.String, failed: Schema.Array(Schema.String) },
  SucceededDownload: {},
  ElapsedDownloadWait: { count: Schema.Number },
  PressedFindShortcut: {},
  OpenedRowMenu: {
    path: Schema.String,
    kind: Schema.Literals(["file", "directory"]),
    x: Schema.Number,
    y: Schema.Number,
  },
  DismissedRowMenu: {},
  OpenedOpenWithMenu: {},
  DismissedOpenWithMenu: {},
  ChangedFileActions: {
    editors: Schema.Array(EditorId),
    revealKind: Schema.NullOr(FileManagerRevealKind),
  },
  PickedRowMenuItem: { value: Schema.String },
  PressedTreeKey: { key: Schema.String },
  FocusedRow: { path: Schema.String },
  /** The row to focus was scrolled out of the virtual list; it is drawn after the next paint. */
  MissedRowFocus: { path: Schema.String },
  PaintedMissedRow: { path: Schema.String },
  SucceededOpenInEditor: {},
  FailedOpenInEditor: { message: Schema.String },
  SettledCopyFile: { outcome: CopyFileOutcome },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type FileBrowserMessage = typeof FileBrowserMessage.Type;

export const FileBrowserEvents = UiSchema.TaggedEnum({
  /** `preview`: a single click, whose tab the next file browsed to replaces. */
  RequestedOpenFile: { path: Schema.String, preview: Schema.Boolean },
  /** "Add to prompt" from the row menu; dragging a row carries the same mention. */
  RequestedMention: { path: Schema.String },
  /** "Open preview" on a markdown file; only with `canOpenPreview`. */
  RequestedOpenPreview: { path: Schema.String },
  /** apps/web's onSelectedFilesChange: the selected files, folders left out. */
  ChangedSelectedFiles: { paths: Schema.Array(Schema.String) },
  /** Refresh was pressed, which also reloads the open file's preview. */
  RefreshedFiles: {},
});
export type FileBrowserEvents = typeof FileBrowserEvents.Type;

const selectedFiles = (selection: ReadonlyArray<string>, rows: ReadonlyArray<Row>) =>
  selection.filter((selected) =>
    rows.some(({ entry }) => entry.path === selected && entry.kind === "file"),
  );

/** apps/web: a selected file's menu downloads every selected file, another only itself. */
const downloadPaths = (
  path: string,
  selection: ReadonlyArray<string>,
  rows: ReadonlyArray<Row>,
) => {
  const files = selectedFiles(selection, rows);
  return files.includes(path) ? files : [path];
};

/** apps/web's onSelectedFilesChange, told only when the selected files change. */
const selectedFilesChanged = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  rows: ReadonlyArray<Row>,
) => {
  const was = selectedFiles(before, rows);
  const now = selectedFiles(after, rows);
  return was.length === now.length && was.every((path, index) => path === now[index])
    ? []
    : [FileBrowserEvents.ChangedSelectedFiles({ paths: now.map(projectPanelPath) })];
};

// apps/web: a quick local download finishes without flashing the progress toast.
const WaitBeforeDownloadToast = Command.make(
  "t3/files/WaitBeforeDownloadToast",
  { args: { count: Schema.Number } },
  ({ count }) =>
    Effect.sleep("300 millis").pipe(Effect.as(FileBrowserMessage.ElapsedDownloadWait({ count }))),
);

const SearchInput = Html.ref("FileBrowserSearch", "input");
const TreeRow = Html.ref("FileBrowserRow", "button");

/** The refresh button: every listing and search of this workspace reads again. */
class RefreshFiles extends Command.Service<RefreshFiles>()("t3/files/RefreshFiles", {
  args: {
    environmentId: EnvironmentId,
    cwd: Schema.String,
    directories: Schema.Array(Schema.String),
    query: Schema.String,
  },
  invalidates: ({ environmentId, cwd, directories, query }) => [
    ...directories.map((directoryPath) =>
      ListDirectory.entry({ environmentId, cwd, directoryPath }),
    ),
    ...(query.length > 0 ? [SearchEntries.entry({ environmentId, cwd, query })] : []),
  ],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

// apps/web's fileTreeExpansion key and shape: each workspace's open folders, the latest workspace
// first, capped so worktrees that come and go don't grow storage.
const expandedRoots = storedJson(
  "t3code.fileTreeExpandedDirectories",
  Schema.Array(Schema.Struct({ root: Schema.String, paths: Schema.Array(Schema.String) })),
);
const MAX_STORED_ROOTS = 20;
const MAX_STORED_PATHS_PER_ROOT = 100;
const expansionRoot = (props: Pick<FileBrowserProps, "environmentId" | "cwd">) =>
  `${props.environmentId}:${props.cwd}`;

/** apps/web's nearestToRoot: every restored folder is listed on open, so the shallowest stay. */
const nearestToRoot = (paths: ReadonlyArray<string>) =>
  paths.length <= MAX_STORED_PATHS_PER_ROOT
    ? paths
    : paths
        .toSorted((left, right) => left.split("/").length - right.split("/").length)
        .slice(0, MAX_STORED_PATHS_PER_ROOT);

// apps/web's tree names a folder with a trailing slash; this tree names it without.
const readExpanded = (props: Pick<FileBrowserProps, "environmentId" | "cwd">) =>
  nearestToRoot(
    expandedRoots.readOr([]).find((entry) => entry.root === expansionRoot(props))?.paths ?? [],
  ).map((path) => path.replace(/\/$/, ""));

/** apps/web's writeExpandedDirectories. */
export const SaveExpanded = Command.make(
  "t3/files/SaveExpanded",
  { args: { root: Schema.String, paths: Schema.Array(Schema.String) } },
  ({ root, paths }) =>
    Effect.sync(() => {
      const others = expandedRoots.readOr([]).filter((entry) => entry.root !== root);
      const next = paths.length > 0 ? [{ root, paths: nearestToRoot(paths) }, ...others] : others;
      expandedRoots.write(next.slice(0, MAX_STORED_ROOTS));
      return Component.noop;
    }),
);
const saveExpanded = (
  props: Pick<FileBrowserProps, "environmentId" | "cwd">,
  paths: ReadonlyArray<string>,
) => SaveExpanded.make({ root: expansionRoot(props), paths: paths.map((path) => `${path}/`) });

/**
 * Where the tree was scrolled when one of its rows opened a file. apps/web keeps one tree for the
 * Files and file tabs; here the opened tab's explorer is a new tree, which starts at this offset
 * and leaves that file's row in place, so a double click's second press lands on the same row.
 */
const storedOpening = (cwd: string) =>
  storedSessionJson(
    `t3code.effect.fileTree.opening.${cwd}`,
    Schema.Struct({
      offset: Schema.Number,
      path: Schema.String,
      at: Schema.optional(Schema.Number),
    }),
  );

/** The longest gap between a double click's presses, as browsers default to. */
const DOUBLE_CLICK_MS = 500;

// A double click's presses are told apart in milliseconds, so they read Effect's clock as they land.
export const StampFilePress = Command.make(
  "t3/FileBrowser/StampFilePress",
  { args: { path: Schema.String, offset: Schema.Number } },
  ({ path, offset }) =>
    Effect.map(Clock.currentTimeMillis, (at) =>
      FileBrowserMessage.StampedFilePress({ path, offset, at }),
    ),
);

export const StampTreeDoubleClick = Command.make(
  "t3/FileBrowser/StampTreeDoubleClick",
  { args: {} },
  () =>
    Effect.map(Clock.currentTimeMillis, (at) => FileBrowserMessage.StampedTreeDoubleClick({ at })),
);

const editorLabel = (id: EditorId) => editorDisplayName(id);

// apps/web's tree menu: preview, the file context menu, then download, copy and mention actions.
const rowMenuItems = (
  model: Pick<FileBrowserModel, "editors" | "revealKind">,
  target: { readonly path: string; readonly kind: "file" | "directory" },
  canOpenPreview: boolean,
  canCopyFiles: boolean,
  downloadCount: number,
  m: M,
) => {
  const revealLabel =
    model.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : model.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  const isFile = target.kind === "file";
  return [
    ...(isFile ? [{ value: "open-in-new-tab", label: m(msg("Open in new tab")) }] : []),
    ...(canOpenPreview && isFile && isMarkdownPath(target.path)
      ? [{ value: "open-preview", label: m(msg("Open preview")) }]
      : []),
    ...(model.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg({ context: "verb, opens a file" })`Open`) }]
      : []),
    ...(model.revealKind !== null ? [{ value: "reveal-in-folder", label: revealLabel }] : []),
    ...(model.editors.some((id) => id !== "file-manager")
      ? [{ value: "open-with", label: m(msg("Open with")) }]
      : []),
    ...(isFile
      ? [
          {
            value: "download",
            label:
              downloadCount > 1
                ? m(
                    msg`${plural({ count: downloadCount }, { one: part`Download ${{ count: downloadCount }} file`, other: part`Download ${{ count: downloadCount }} files` })}`,
                  )
                : m(msg({ context: "verb, saves a file" })`Download`),
          },
        ]
      : []),
    ...(isFile && canCopyFiles ? [{ value: "copy-file", label: m(msg("Copy file")) }] : []),
    { value: "copy-path", label: m(msg("Copy path")) },
    { value: "copy-mention", label: m(msg("Copy mention")) },
    { value: "add-to-chat", label: m(msg("Add to chat")) },
  ];
};

const revealKindForOs = (os: string): FileManagerRevealKind =>
  os === "darwin" ? "finder" : os === "windows" ? "file-explorer" : "files";

/** The folder that holds a path; "" is the workspace root. */
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** Every folder above a path, outermost first. */
const ancestorsOf = (path: string) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join("/"));

const compareEntries = (left: FilesApi.WorkspaceEntry, right: FilesApi.WorkspaceEntry) =>
  left.kind === right.kind
    ? left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" })
    : left.kind === "directory"
      ? -1
      : 1;

interface Row {
  readonly entry: FilesApi.WorkspaceEntry;
  readonly depth: number;
  readonly label: string;
}

/**
 * apps/web's filtered tree: each match under its folders, all open, and a folder holding only
 * one folder folded into it ("app/web").
 */
function searchRows(results: ReadonlyArray<FilesApi.WorkspaceEntry>): ReadonlyArray<Row> {
  const children = new Map<string, Map<string, FilesApi.WorkspaceEntry>>();
  const add = (entry: FilesApi.WorkspaceEntry) => {
    const parent = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
    const siblings = children.get(parent) ?? new Map<string, FilesApi.WorkspaceEntry>();
    children.set(parent, siblings);
    if (siblings.has(entry.path)) return;
    siblings.set(entry.path, entry);
    if (parent.length > 0) add({ path: parent, kind: "directory", ignored: entry.ignored });
  };
  for (const entry of results) add(entry);
  const rows: Array<Row> = [];
  const walk = (directory: string, depth: number) => {
    for (const entry of [...(children.get(directory)?.values() ?? [])].sort(compareEntries)) {
      let folder = entry;
      let label = entry.path.split("/").at(-1) ?? entry.path;
      while (folder.kind === "directory") {
        const inside = [...(children.get(folder.path)?.values() ?? [])];
        if (inside.length !== 1 || inside[0]!.kind !== "directory") break;
        folder = inside[0]!;
        label = `${label}/${folder.path.split("/").at(-1)}`;
      }
      rows.push({ entry: folder, depth, label });
      if (folder.kind === "directory") walk(folder.path, depth + 1);
    }
  };
  walk("", 0);
  return rows;
}

type Listing = AsyncResult.AsyncResult<FilesApi.WorkspaceEntryList, FilesApi.FilesRequestError>;

/** What the tree shows: each watched folder's listing, by folder path, and the search's. */
interface TreeData {
  readonly listings: ReadonlyMap<string, Listing>;
  readonly search: Listing;
}

const treeData = (
  queries: {
    readonly dirs: ReadonlyArray<{
      readonly args: { readonly directoryPath: string };
      readonly result: Listing;
    }>;
    readonly search: Listing;
  },
  model: FileBrowserModel,
): TreeData => ({
  listings: new Map(queries.dirs.map(({ args, result }) => [args.directoryPath, result])),
  // The query keeps its last Success while new args wait, as apps/web's debounce does, except
  // after a clear: typing again at once would bring back the matches of the search before it.
  search:
    model.searchCleared && AsyncResult.isWaiting(queries.search)
      ? AsyncResult.initial(true)
      : queries.search,
});

/** A folder's entries, folders first, once read; the last read while a new one loads. */
const entriesOf = (data: TreeData, directory: string) => {
  const listing = data.listings.get(directory);
  if (listing === undefined || !AsyncResult.isSuccess(listing)) return undefined;
  return listing.value.entries.toSorted(compareEntries);
};

/** The search's matches; null while no search has answered, which shows the tree. */
const searchResultsOf = (model: FileBrowserModel, data: TreeData) => {
  const query = model.search.trim().toLowerCase();
  if (query.length === 0 || !AsyncResult.isSuccess(data.search)) return null;
  // The server ranks loosely; the tree keeps paths that hold the query, as apps/web's.
  return data.search.value.entries.filter((entry) => entry.path.toLowerCase().includes(query));
};

function visibleRows(model: FileBrowserModel, data: TreeData): ReadonlyArray<Row> {
  const results = searchResultsOf(model, data);
  if (results !== null) return searchRows(results);
  const rows: Array<Row> = [];
  const walk = (directory: string, depth: number) => {
    const entries = entriesOf(data, directory);
    if (!entries) return;
    for (const entry of entries) {
      // Pierre's flattened folders: an open folder holding only one folder shares its row
      // ("src/app"), which opens and closes as the last folder.
      let folder = entry;
      let label = entry.path.split("/").at(-1) ?? entry.path;
      while (folder.kind === "directory" && model.expanded[folder.path] === true) {
        const only = onlyChildFolder(data, folder.path);
        if (only === undefined) break;
        folder = only;
        label = `${label}/${only.path.split("/").at(-1)}`;
      }
      rows.push({ entry: folder, depth, label });
      if (folder.kind === "directory" && model.expanded[folder.path] === true) {
        walk(folder.path, depth + 1);
      }
    }
  };
  walk("", 0);
  return rows;
}

/** A listed folder's sole entry when that is a folder. */
const onlyChildFolder = (data: TreeData, directory: string) => {
  const inside = entriesOf(data, directory);
  return inside?.length === 1 && inside[0]!.kind === "directory" ? inside[0] : undefined;
};

/** A symlink to its own parent lists itself as an only child without end. */
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

/** Every folder in the loaded listings, ignored ones included. */
const loadedFolderEntries = (data: TreeData) =>
  [...data.listings.keys()].flatMap(
    (directory) => entriesOf(data, directory)?.filter((entry) => entry.kind === "directory") ?? [],
  );

// An ignored folder such as `node_modules` can hold tens of thousands of entries, so expand all
// skips ignored folders. They still open by hand.
const expandableFolders = (data: TreeData) =>
  loadedFolderEntries(data)
    .filter((entry) => !entry.ignored)
    .map((entry) => entry.path);

/** apps/web's toggle: collapses only once every expandable folder is open, else opens them. */
const allFoldersExpanded = (model: FileBrowserModel, data: TreeData) => {
  const folders = expandableFolders(data);
  return folders.length > 0 && folders.every((path) => model.expanded[path] === true);
};

/**
 * Folders a fresh listing opens: an only-child folder under one just opened (unless it is ignored
 * and its parent is not), and with expand all on, every expandable folder it lists.
 */
const foldersToOpen = (model: FileBrowserModel, data: TreeData, listed: ReadonlyArray<string>) => {
  const expanded: Record<string, boolean> = { ...model.expanded };
  const opening: Record<string, number> = { ...model.opening };
  for (const path of listed) {
    const remaining = opening[path];
    if (remaining === undefined) continue;
    delete opening[path];
    const child = onlyChildFolder(data, path);
    const parentIgnored =
      entriesOf(data, parentOf(path))?.find((entry) => entry.path === path)?.ignored === true;
    if (child === undefined || remaining === 0 || (child.ignored && !parentIgnored)) continue;
    if (expanded[child.path] === true) continue;
    expanded[child.path] = true;
    opening[child.path] = remaining - 1;
  }
  if (model.expandAll && model.search.trim().length === 0) {
    for (const path of listed) {
      for (const entry of entriesOf(data, path) ?? []) {
        if (entry.kind === "directory" && !entry.ignored) expanded[entry.path] = true;
      }
    }
  }
  return { expanded, opening };
};

const expandedList = (expanded: Readonly<Record<string, boolean>>) =>
  Object.keys(expanded).filter((path) => expanded[path] === true);

const focusRow = (path: string) =>
  HtmlCommand.focus(TreeRow.at(path), ({ found }) =>
    found ? Component.noop : FileBrowserMessage.MissedRowFocus({ path }),
  );

/** A folder opened by hand opens its only-child folders as they list; closing one ends expand all. */
const folderToggled = (
  model: Pick<FileBrowserModel, "expanded" | "opening" | "expandAll">,
  path: string,
  open: boolean,
) => ({
  expanded: { ...model.expanded, [path]: open },
  opening: open
    ? { ...model.opening, [path]: MAX_FOLDERS_OPENED_WITH_PARENT }
    : Object.fromEntries(Object.entries(model.opening).filter(([key]) => key !== path)),
  expandAll: open && model.expandAll,
});

/** apps/web's drag mention: a selected row carries the whole selection, another only itself. */
const dragMentions = (path: string, selection: ReadonlyArray<string>) =>
  (selection.includes(path) ? selection : [path])
    .map((selected) => serializeComposerFileLink(projectPanelPath(selected)))
    .join(" ");

/** The rows from `from` to `to`, in the order shown; just `to` when `from` is not shown. */
const rowRange = (rows: ReadonlyArray<Row>, from: string, to: string) => {
  const start = rows.findIndex((row) => row.entry.path === from);
  const end = rows.findIndex((row) => row.entry.path === to);
  if (start === -1 || end === -1) return [to];
  return rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.entry.path);
};

export const FileBrowserNoDeps = Html.component({
  name: "FileBrowser",
  props: FileBrowserProps,
  model: FileBrowserModel,
  message: FileBrowserMessage,
  events: FileBrowserEvents,
  reads: { i18n: I18n, canCopyFiles: DesktopCopyFile },
  queries: {
    // The workspace root and every open folder. A refetch keeps the last listing showing.
    dirs: {
      queryMany: ListDirectory,
      args: ({ model, props }) =>
        props.cwd.length === 0
          ? []
          : ["", ...expandedList(model.expanded)].map((directoryPath) => ({
              environmentId: props.environmentId,
              cwd: props.cwd,
              directoryPath,
            })),
      onChange: (_, changes) => {
        const listed = changes.flatMap(({ args, result }) =>
          AsyncResult.isSuccess(result) ? [args.directoryPath] : [],
        );
        // A folder that vanished since it was saved as expanded is not an error; it closes.
        const failed = changes.flatMap(({ args, result }) =>
          AsyncResult.isFailure(result) && args.directoryPath !== "" ? [args.directoryPath] : [],
        );
        return listed.length === 0 && failed.length === 0
          ? undefined
          : FileBrowserMessage.ChangedListings({ listed, failed });
      },
    },
    clientHost: {
      query: LiveClientHostEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    search: {
      query: SearchEntries,
      debounce: "200 millis",
      args: ({ model, props }) => {
        const query = model.search.trim();
        return query.length === 0 || props.cwd.length === 0
          ? undefined
          : { environmentId: props.environmentId, cwd: props.cwd, query };
      },
      onChange: (result) =>
        AsyncResult.isWaiting(result) || AsyncResult.isInitial(result)
          ? undefined
          : FileBrowserMessage.AnsweredSearch(),
    },
  },
  restore: false,
}).make({
  init: ($) => {
    const opening = storedOpening($.props.cwd)
      .read()
      .pipe(
        Option.filter(({ path }) => path === projectEntryPath($.props.selectedPath)),
        Option.getOrNull,
      );
    return $.set({
      expanded: Object.fromEntries(readExpanded($.props).map((path) => [path, true])),
      search: "",
      searchCleared: false,
      menu: null,
      openWithOpen: false,
      editors: [],
      revealKind: null,
      notice: null,
      focusedPath: "",
      scrollPath: "",
      scrollRequest: 0,
      revealPending: "",
      selection: [],
      selectionAnchor: "",
      openedFromTree: opening?.path ?? "",
      openedAt: opening?.at ?? 0,
      offset: opening?.offset ?? 0,
      restoredOffset: opening?.offset ?? 0,
      expandAll: false,
      opening: {},
      tooltip: null,
      downloads: 0,
    });
  },
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    ChangedListings: ($, { listed, failed }) => {
      const opened = foldersToOpen($.model, treeData($.queries, $.model), listed);
      const expanded = {
        ...opened.expanded,
        ...Object.fromEntries(failed.map((path) => [path, false])),
      };
      const openedMore = expandedList(expanded).some((path) => $.model.expanded[path] !== true);
      const closed = $.evolve({ expanded, opening: opened.opening }).run(
        ...(openedMore ? [saveExpanded($.props, expandedList(expanded))] : []),
      );
      const pending = $.model.revealPending;
      // The revealed file's row exists once its folder has loaded; scroll to it then.
      return pending.length > 0 && listed.includes(parentOf(pending))
        ? closed.evolve({
            revealPending: "",
            scrollPath: pending,
            scrollRequest: (n) => n + 1,
          })
        : closed;
    },
    // apps/web reveals the open file in the explorer: the search clears, its folders open, and its
    // row is selected, holds the tab stop and scrolls into view.
    RequestedReveal: ($, { path: requested, explicit }) => {
      // A trailing slash names a folder: it opens too, and its own row is the one shown.
      const folder = requested.endsWith("/");
      const path = folder ? requested.replace(/\/+$/, "") : requested;
      // A file opened from this tree is already in view; revealing it would close the search.
      if (!explicit && path === $.model.openedFromTree) return $.evolve({ openedFromTree: "" });
      const ancestors = folder ? [...ancestorsOf(path), path] : ancestorsOf(path);
      const expanded = {
        ...$.model.expanded,
        ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
      };
      const ready = entriesOf(treeData($.queries, $.model), parentOf(path)) !== undefined;
      return $.evolve({
        expanded,
        search: "",
        searchCleared: true,
        selection: [path],
        selectionAnchor: path,
        focusedPath: path,
        openedFromTree: "",
        revealPending: ready ? "" : path,
        ...(ready ? { scrollPath: path, scrollRequest: $.model.scrollRequest + 1 } : {}),
      }).emit(
        ...selectedFilesChanged(
          $.model.selection,
          [path],
          visibleRows($.model, treeData($.queries, $.model)),
        ),
      );
    },
    PressedRefresh: ($) =>
      $.run(
        RefreshFiles.make({
          environmentId: $.props.environmentId,
          cwd: $.props.cwd,
          directories: ["", ...expandedList($.model.expanded)],
          query: $.model.search.trim(),
        }),
      ).emit(FileBrowserEvents.RefreshedFiles()),
    ScrolledTree: ($, { offset }) => $.evolve({ offset }),
    DoubleClickedFile: ($, { path }) =>
      $.evolve({ openedAt: 0 }).emit(
        FileBrowserEvents.RequestedOpenFile({ path: projectPanelPath(path), preview: false }),
      ),
    // The other tree's row opened this file and this one has yet to draw that row, so the
    // double click's second press lands on the tree itself.
    DoubleClickedTree: ($) =>
      $.props.selectedPath !== "" && $.model.openedAt !== 0
        ? $.run(StampTreeDoubleClick.make({}))
        : $,
    StampedTreeDoubleClick: ($, { at }) =>
      $.props.selectedPath !== "" && at - $.model.openedAt < DOUBLE_CLICK_MS
        ? $.evolve({ openedAt: 0 }).emit(
            FileBrowserEvents.RequestedOpenFile({ path: $.props.selectedPath, preview: false }),
          )
        : $,
    StampedFilePress: ($, { path, offset, at }) =>
      $.run(storedOpening($.props.cwd).save({ offset, path, at })).emit(
        FileBrowserEvents.RequestedOpenFile({ path: projectPanelPath(path), preview: true }),
      ),
    PressedRow: ($, { path, kind, toggle, range }) => {
      const rows = visibleRows($.model, treeData($.queries, $.model));
      // Until a row is picked, the open file's row shows selected, so a modified click starts
      // from it, as apps/web's tree holds it selected.
      const shown = projectEntryPath($.props.selectedPath).replace(/\/+$/, "");
      const current = $.model.selection.length > 0 || shown === "" ? $.model.selection : [shown];
      if (toggle) {
        const selection = current.includes(path)
          ? current.filter((selected) => selected !== path)
          : [...current, path];
        return $.evolve({ selection, selectionAnchor: path, focusedPath: path }).emit(
          ...selectedFilesChanged($.model.selection, selection, rows),
        );
      }
      if (range) {
        const anchor = $.model.selectionAnchor || current[0] || path;
        const selection = rowRange(rows, anchor, path);
        return $.evolve({ selection, focusedPath: path }).emit(
          ...selectedFilesChanged($.model.selection, selection, rows),
        );
      }
      const selected = $.evolve({ selection: [path], selectionAnchor: path }).emit(
        ...selectedFilesChanged($.model.selection, [path], rows),
      );
      if (kind === "file") {
        return selected
          .evolve({
            focusedPath: path,
            // The open file opens no reveal, so only a new one is marked.
            openedFromTree: path === projectEntryPath($.props.selectedPath) ? "" : path,
          })
          .run(StampFilePress.make({ path, offset: $.model.offset }));
      }
      if (searchResultsOf($.model, treeData($.queries, $.model)) !== null) {
        // A folder picked from search results opens in the tree, with its only-child folders.
        const ancestors = path
          .split("/")
          .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
        const expanded = {
          ...$.model.expanded,
          ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
        };
        const opening = { ...$.model.opening, [path]: MAX_FOLDERS_OPENED_WITH_PARENT };
        return selected
          .evolve({ expanded, opening, search: "", searchCleared: true })
          .run(saveExpanded($.props, expandedList(expanded)));
      }
      const changes = folderToggled($.model, path, $.model.expanded[path] !== true);
      return selected
        .evolve({ ...changes, focusedPath: path })
        .run(saveExpanded($.props, expandedList(changes.expanded)));
    },
    ToggledAllFolders: ($) => {
      const data = treeData($.queries, $.model);
      if ($.model.expandAll || allFoldersExpanded($.model, data)) {
        return $.evolve({ expanded: {}, opening: {}, expandAll: false }).run(
          saveExpanded($.props, []),
        );
      }
      const expanded = {
        ...$.model.expanded,
        ...Object.fromEntries(expandableFolders(data).map((path) => [path, true])),
      };
      return $.evolve({ expanded, expandAll: true }).run(
        saveExpanded($.props, expandedList(expanded)),
      );
    },
    // The search replaces the rows the restored offset was for.
    UpdatedSearch: ($, { value }) =>
      $.evolve({
        search: value,
        searchCleared: value.trim().length === 0 || $.model.searchCleared,
        restoredOffset: 0,
      }),
    AnsweredSearch: ($) => ($.model.searchCleared ? $.evolve({ searchCleared: false }) : $),
    // apps/web: Escape clears a query; on an empty field it leaves the field.
    PressedEscapeInSearch: ($, { repeat }) =>
      $.model.search.length > 0 || repeat
        ? $.evolve({ search: "", searchCleared: true })
        : $.run(HtmlCommand.Blur.make({ ref: SearchInput }).pipe(Command.asNoop)),
    ElapsedDownloadWait: ($, { count }) =>
      $.model.downloads === 0 ? $ : $.send(Toast.Owner, downloadToast($.reads.i18n.locale, count)),
    SucceededDownload: ($) =>
      $.evolve({ downloads: (downloads) => Math.max(0, downloads - 1) }).send(
        Toast.Owner,
        Toast.close(DOWNLOAD_TOAST),
      ),
    // Same id as the pending toast: the error takes its place, or shows again if it was dismissed.
    FailedDownload: ($, { message, failed }) =>
      $.evolve({ downloads: (downloads) => Math.max(0, downloads - 1) }).send(
        Toast.Owner,
        downloadFailedToast($.reads.i18n.locale, message, failed),
      ),
    PressedFindShortcut: ($) =>
      $.run(HtmlCommand.Focus.make({ ref: SearchInput }).pipe(Command.asNoop)),
    OpenedRowMenu: ($, menu) => $.evolve({ menu, openWithOpen: false }),
    DismissedRowMenu: ($) => $.evolve({ menu: null, openWithOpen: false }),
    SettledCopyFile: ($, { outcome }) => {
      const toast = copyFileOutcomeToast(messagesFor($.reads.i18n.locale), outcome);
      return toast === null ? $ : $.send(Toast.Owner, toast);
    },
    OpenedOpenWithMenu: ($) => $.evolve({ openWithOpen: true }),
    DismissedOpenWithMenu: ($) => $.evolve({ openWithOpen: false }),
    ChangedFileActions: ($, { editors, revealKind }) => $.evolve({ editors, revealKind }),
    PickedRowMenuItem: ($, { value }) => {
      const menu = $.model.menu;
      if (menu === null) return $;
      const step = $.evolve({ menu: null, openWithOpen: false });
      const open = (editor: EditorId, reveal: boolean) =>
        step.run(
          OpenFileInEditor.make({
            cwd: $.props.cwd,
            relativePath: menu.path,
            editor,
            line: 0,
            reveal,
          }).pipe(
            Command.match({
              onSuccess: () => FileBrowserMessage.SucceededOpenInEditor(),
              onFailure: (error) =>
                FileBrowserMessage.FailedOpenInEditor({ message: FilesApi.filesErrorText(error) }),
            }),
          ),
        );
      if (value === "open") return open("file-manager", false);
      if (value === "reveal-in-folder") return open("file-manager", true);
      if (value === "add-to-chat")
        return step.emit(FileBrowserEvents.RequestedMention({ path: projectPanelPath(menu.path) }));
      if (value === "open-in-new-tab")
        return step.emit(
          FileBrowserEvents.RequestedOpenFile({
            path: projectPanelPath(menu.path),
            preview: false,
          }),
        );
      if (value === "open-preview")
        return step.emit(
          FileBrowserEvents.RequestedOpenPreview({ path: projectPanelPath(menu.path) }),
        );
      if (value === "download") {
        // apps/web: the whole file is read into memory before the browser saves it. A file on
        // this computer is usually done before a toast could be read, so only it waits; one from
        // another machine shows the toast as soon as it is clicked.
        const local = AsyncResult.isSuccess($.queries.clientHost) && $.queries.clientHost.value;
        const paths = downloadPaths(
          menu.path,
          $.model.selection,
          visibleRows($.model, treeData($.queries, $.model)),
        );
        const counted = step.evolve({ downloads: (downloads) => downloads + 1 });
        return (
          local
            ? counted.run(WaitBeforeDownloadToast.make({ count: paths.length }))
            : counted.send(Toast.Owner, downloadToast($.reads.i18n.locale, paths.length))
        ).run(
          DownloadWorkspaceFile.make({
            cwd: $.props.cwd,
            relativePaths: paths.map(projectPanelPath),
          }).pipe(
            Command.map(({ failed, message }) =>
              failed.length === 0
                ? FileBrowserMessage.SucceededDownload()
                : FileBrowserMessage.FailedDownload({
                    message,
                    failed: paths.length > 1 ? failed : [],
                  }),
            ),
          ),
        );
      }
      if (value === "copy-file") {
        return step.send(Toast.Owner, copyFileStartedToast(messagesFor($.reads.i18n.locale))).run(
          CopyFile.make({
            environmentId: $.props.environmentId,
            source: { _tag: "Workspace", cwd: $.props.cwd, path: projectPanelPath(menu.path) },
          }).pipe(Command.map((outcome) => FileBrowserMessage.SettledCopyFile({ outcome }))),
        );
      }
      if (value === "copy-mention" || value === "copy-path") {
        return step.evolve({ notice: messagesFor($.reads.i18n.locale)(msg("Copied")) }).run(
          CopyText.make({
            text:
              value === "copy-path"
                ? workspaceHostPath($.props.cwd, menu.path)
                : serializeComposerFileLink(projectPanelPath(menu.path)),
          }),
        );
      }
      const editor = $.model.editors.find((id) => `editor:${id}` === value);
      return editor ? open(editor, false) : step;
    },
    FocusedRow: ($, { path }) =>
      path === $.model.focusedPath ? $.model : $.evolve({ focusedPath: path }),
    MissedRowFocus: ($, { path }) =>
      $.run(HtmlCommand.waitForPaint(() => FileBrowserMessage.PaintedMissedRow({ path }))),
    PaintedMissedRow: ($, { path }) =>
      path === $.model.focusedPath
        ? $.run(HtmlCommand.focus(TreeRow.at(path), () => Component.noop))
        : $.model,
    PressedTreeKey: ($, { key }) => {
      const rows = visibleRows($.model, treeData($.queries, $.model));
      if (rows.length === 0) return $;
      const index = Math.max(
        0,
        rows.findIndex((row) => row.entry.path === $.model.focusedPath),
      );
      const current = rows[index]!.entry;
      const moveTo = (target: number) => {
        const next = rows[Math.min(rows.length - 1, Math.max(0, target))]!.entry.path;
        return $.evolve({
          focusedPath: next,
          scrollPath: next,
          scrollRequest: (n) => n + 1,
        }).run(focusRow(next));
      };
      const toggle = (path: string, open: boolean) => {
        const changes = folderToggled($.model, path, open);
        return $.evolve(changes).run(saveExpanded($.props, expandedList(changes.expanded)));
      };
      switch (key) {
        case "ArrowDown":
          return moveTo(index + 1);
        case "ArrowUp":
          return moveTo(index - 1);
        case "Home":
          return moveTo(0);
        case "End":
          return moveTo(rows.length - 1);
        case "ArrowRight":
          if (current.kind !== "directory") return $;
          return $.model.expanded[current.path] === true
            ? moveTo(index + 1)
            : toggle(current.path, true);
        case "ArrowLeft": {
          if (current.kind === "directory" && $.model.expanded[current.path] === true) {
            return toggle(current.path, false);
          }
          // A flattened row ("src/app") stands for its folders, so the nearest shown one is used.
          const parentIndex = ancestorsOf(current.path)
            .map((ancestor) => rows.findIndex((row) => row.entry.path === ancestor))
            .findLast((found) => found !== -1 && found < index);
          return parentIndex === undefined ? $ : moveTo(parentIndex);
        }
        default:
          return $;
      }
    },
    SucceededOpenInEditor: ($) => $.evolve({ notice: null }),
    FailedOpenInEditor: ($, { message }) =>
      $.evolve({
        notice: `${messagesFor($.reads.i18n.locale)(msg("Could not open file"))}. ${message}`,
      }),
  },
  subscriptions: ({ props }) => [
    projectEntryPath(props.selectedPath).length > 0 &&
      Subscription.make(
        `reveal:${projectEntryPath(props.selectedPath)}`,
        Stream.make(
          FileBrowserMessage.RequestedReveal({
            path: projectEntryPath(props.selectedPath),
            explicit: false,
          }),
        ),
      ),
    props.revealRequest != null &&
      props.revealRequest.path.length > 0 &&
      Subscription.make(
        `reveal-request:${props.revealRequest.seq}`,
        Stream.make(
          FileBrowserMessage.RequestedReveal({
            path: projectEntryPath(props.revealRequest.path),
            explicit: true,
          }),
        ),
      ),
    Subscription.make(
      "file-actions",
      Stream.unwrap(
        Effect.map(ServerConfig.ServerConfig, (server) =>
          server.config.pipe(
            ServerConfig.selectConfig(["availableEditors", "environment"], (config) => ({
              editors: config.availableEditors,
              // apps/web's FileContextMenu: reveal needs the server's file manager.
              revealKind:
                config.shellRevealInFileManager === true &&
                config.availableEditors.includes("file-manager")
                  ? (config.shellRevealInFileManagerKind ??
                    revealKindForOs(config.environment.platform.os))
                  : null,
            })),
            Stream.map((actions) => FileBrowserMessage.ChangedFileActions(actions)),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const tips: Tips<FileBrowserMessage> = {
      openId: model.tooltip,
      onOpen: (id) => FileBrowserMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => FileBrowserMessage.RequestedCloseTooltip({ id }),
    };
    const data = treeData(h.queries, model);
    const rows = visibleRows(model, data);
    const root = data.listings.get("");
    const rootEntries = entriesOf(data, "");
    const refreshing = root !== undefined && AsyncResult.isWaiting(root);
    const rootLoading = root !== undefined && AsyncResult.isInitial(root) && root.waiting;
    const collapsesAll = model.expandAll || allFoldersExpanded(model, data);
    const hasFolders = (rootEntries ?? []).some((entry) => entry.kind === "directory");
    const searchActive = model.search.trim().length > 0;
    const searchResults = searchResultsOf(model, data);
    const searching = searchActive && AsyncResult.isWaiting(data.search);
    const searchTruncated =
      searchActive && AsyncResult.isSuccess(data.search) && data.search.value.truncated;
    const noMatches = searchActive && searchResults !== null && rows.length === 0;
    const failure =
      root !== undefined && AsyncResult.isFailure(root)
        ? root
        : searchActive && AsyncResult.isFailure(data.search)
          ? data.search
          : null;
    const error =
      failure === null
        ? null
        : Option.match(AsyncResult.error(failure), {
            onSome: FilesApi.filesErrorText,
            onNone: () => Cause.pretty(failure.cause),
          });
    // apps/web reveals an open file's row and focuses it, so panel focus beside a file lands on
    // that row; with no file open it lands on the search, as apps/web's tree default.
    const openFilePath = projectEntryPath(props.selectedPath).replace(/\/+$/, "");
    const focusesOpenFile =
      openFilePath.length > 0 &&
      rows.some((row) => row.entry.path === openFilePath && row.entry.kind === "file");
    // A file tab's explorer mounts fresh, so the panel's focus would land in the search before the
    // open file's row lists. Nothing claims it meanwhile, and the panel tries again after paints.
    const awaitingOpenFile =
      openFilePath.length > 0 &&
      !focusesOpenFile &&
      (root === undefined || AsyncResult.isInitial(root) || model.revealPending === openFilePath);
    const tabStop = rows.some((row) => row.entry.path === model.focusedPath)
      ? model.focusedPath
      : (rows[0]?.entry.path ?? "");

    const row = (index: number) => {
      const { entry, depth, label } = rows[index]!;
      const isDirectory = entry.kind === "directory";
      // A filtered tree shows every match's folders open.
      const expanded = searchResults !== null || model.expanded[entry.path] === true;
      const selected =
        model.selection.length > 0
          ? model.selection.includes(entry.path)
          : entry.path === projectEntryPath(props.selectedPath).replace(/\/+$/, "");
      const listing = data.listings.get(entry.path);
      const loading = isDirectory && listing !== undefined && AsyncResult.isInitial(listing);
      return (
        PlainButton(h)
          .on("click", ({ ctrl, meta, shift }) =>
            FileBrowserMessage.PressedRow({
              path: entry.path,
              kind: entry.kind,
              toggle: ctrl || meta,
              range: shift && !(ctrl || meta),
            }),
          )
          .on("dblclick", ({ ctrl, meta, shift }) =>
            isDirectory || ctrl || meta || shift
              ? undefined
              : FileBrowserMessage.DoubleClickedFile({ path: entry.path }),
          )
          .ref(TreeRow.at(entry.path))
          .attr("role", "treeitem")
          .attr("aria-selected", selected ? "true" : "false")
          .attr("aria-expanded", isDirectory ? (expanded ? "true" : "false") : undefined)
          .attr("aria-level", String(depth + 1))
          .attr("aria-busy", loading ? "true" : undefined)
          .attr("tabindex", entry.path === tabStop ? "0" : "-1")
          .attr(
            "data-workspace-focus-default",
            focusesOpenFile && entry.path === openFilePath ? "" : undefined,
          )
          .attr("data-tree-path", entry.path)
          .attr("title", entry.path)
          .class(
            // apps/web's tree theme: hover and selection tint the row with its own text colour.
            "flex h-6 w-full cursor-pointer items-center gap-[0.3rem] rounded-md pr-2 text-left text-xs text-foreground outline-none transition-colors hover:bg-[color-mix(in_srgb,currentColor_7%,transparent)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-selected:bg-[color-mix(in_srgb,currentColor_12%,transparent)]",
            entry.ignored ? "opacity-55" : "",
            selected ? FORCED_COLORS_SELECTED : "",
          )
          // Pierre's tree as apps/web draws it: 24px rows inset 16px, 18.7px a level.
          .style({ paddingLeft: `${6.4 + depth * 18.7}px` })
          .draggable({ [COMPOSER_MENTION_DRAG_TYPE]: dragMentions(entry.path, model.selection) })
          .on("focus", () => FileBrowserMessage.FocusedRow({ path: entry.path }))
          .on(
            "contextmenu",
            ({ x, y }) =>
              FileBrowserMessage.OpenedRowMenu({ path: entry.path, kind: entry.kind, x, y }),
            { preventDefault: true },
          )
          .children(
            // Folders show only their chevron; files their type icon, in the same 16px slot.
            // The row is named by its label alone, as Pierre's; the spinner shows through aria-busy.
            isDirectory
              ? h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground",
                  )
                  .children(
                    loading
                      ? Spinner(h, { size: 12 })
                      : LucideIcon(h, ChevronRight, { size: 16 }).attr(
                          "class",
                          expanded
                            ? "pointer-events-none size-4 rotate-90 transition-transform"
                            : "pointer-events-none size-4 transition-transform",
                        ),
                  )
              : FileTypeIcon(h, entry.path, 16),
            h.span.class("min-w-0 flex-1 truncate").children(label),
          )
      );
    };

    const menu = model.menu;
    const openWithEditors = model.editors.filter((id) => id !== "file-manager");
    const menuItems =
      menu === null
        ? []
        : rowMenuItems(
            model,
            menu,
            props.canOpenPreview === true,
            h.reads.canCopyFiles,
            downloadPaths(
              menu.path,
              model.selection,
              visibleRows(model, treeData(h.queries, model)),
            ).length,
            m,
          );
    const menuIcon = (value: string) =>
      value === "open"
        ? LucideIcon(h, Pencil, { size: 16 }).attr("class", "pointer-events-none size-4 opacity-80")
        : value === "reveal-in-folder"
          ? LucideIcon(h, FolderTree, { size: 16 }).attr(
              "class",
              "pointer-events-none size-4 opacity-80",
            )
          : null;
    const openWithMenu = (rowMenu: Menu.MenuParts) =>
      Menu.Root(h, {
        key: "open-with",
        props: {
          open: model.openWithOpen,
          items: openWithEditors.map((id) => ({ value: `editor:${id}`, label: editorLabel(id) })),
          parentItem: "open-with",
        },
        onEmit: Menu.events(h, {
          onOpen: () => FileBrowserMessage.OpenedOpenWithMenu(),
          onClose: () => FileBrowserMessage.DismissedOpenWithMenu(),
          onPick: (value) => FileBrowserMessage.PickedRowMenuItem({ value }),
        }),
        view: (submenu) =>
          h.div.class("contents").children(
            Menu.SubmenuTrigger(h, rowMenu, submenu, {
              value: "open-with",
              onOpen: FileBrowserMessage.OpenedOpenWithMenu(),
            }).children(m(msg("Open with")), Menu.SubmenuChevron(h)),
            Menu.Popup(h, submenu)
              .attr("aria-label", m(msg("Open with")))
              .children(
                openWithEditors.map((id) =>
                  Menu.Item(h, submenu, { value: `editor:${id}` })
                    .key(id)
                    .children(editorLabel(id)),
                ),
              ),
          ),
      });

    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col bg-background")
      .attr("data-file-browser-panel", "")
      .on(
        "keydown",
        ({ key, code, meta, ctrl, alt, shift }) =>
          (meta || ctrl) &&
          !alt &&
          !shift &&
          // The physical key stands in on a non-Latin layout, as Select All does.
          resolveEventKeys({
            key,
            code,
            metaKey: meta,
            ctrlKey: ctrl,
            shiftKey: shift,
            altKey: alt,
          }).has("f")
            ? FileBrowserMessage.PressedFindShortcut()
            : undefined,
        { preventDefault: true },
      )
      .children(
        // apps/web's FilesPanel header, inline in the right panel.
        h.div
          .class("mb-1 flex h-9 min-h-9 shrink-0 items-center gap-1 bg-background px-2")
          .children(
            IconButton(h, tips, {
              id: "refresh",
              label: m(msg("Refresh workspace files")),
              tooltip: refreshing ? m(msg("Refreshing…")) : m(msg("Refresh files")),
              onPress: FileBrowserMessage.PressedRefresh(),
              variant: "ghost",
              size: "icon-xs",
              children: refreshing
                ? Spinner(h, { size: 14 })
                : LucideIcon(h, RefreshCw, { size: 14 }).attr(
                    "class",
                    "pointer-events-none size-3.5",
                  ),
            }),
            h.div
              .attr("role", "group")
              .class(
                "relative inline-flex h-7 min-w-0 flex-1 items-center rounded-(--control-radius) border border-transparent bg-transparent text-foreground transition-shadow hover:bg-muted/40 has-[input:focus-visible]:border-ring has-[input:focus-visible]:bg-background has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/24 has-[input:focus-visible]:ring-inset",
              )
              .children(
                h.input
                  .ref(SearchInput)
                  // Native search inputs clear on Escape even during IME composition.
                  .attr("type", "text")
                  .attr("dir", "ltr")
                  .attr("role", "searchbox")
                  .attr("spellcheck", "false")
                  .attr("name", "project-files-search")
                  .attr("aria-label", m(msg`Search ${{ projectName: props.projectName }} files`))
                  .attr("placeholder", m(msg("Search files")))
                  .attr(
                    "data-workspace-focus-default",
                    focusesOpenFile || awaitingOpenFile ? undefined : "",
                  )
                  .class(
                    "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder [&::-webkit-search-cancel-button]:appearance-none",
                  )
                  .value(model.search)
                  .on("input", ({ value }) => FileBrowserMessage.UpdatedSearch({ value }))
                  .on(
                    "keydown",
                    ({ key, composing, repeat }) =>
                      key === "Escape" && !composing
                        ? FileBrowserMessage.PressedEscapeInSearch({ repeat })
                        : undefined,
                    { preventDefault: true },
                  ),
              ),
            hasFolders
              ? IconButton(h, tips, {
                  id: "toggle-folders",
                  label: collapsesAll
                    ? m(msg("Collapse all folders"))
                    : m(msg("Expand all folders")),
                  onPress: FileBrowserMessage.ToggledAllFolders(),
                  variant: "ghost",
                  size: "icon-xs",
                  children: LucideIcon(h, collapsesAll ? ChevronsDownUp : ChevronsUpDown, {
                    size: 14,
                  }).attr("class", "pointer-events-none size-3.5"),
                })
              : null,
          ),
        error !== null
          ? h.button
              .attr("type", "button")
              .class("p-4 text-left text-xs leading-relaxed text-destructive")
              .on("click", () => FileBrowserMessage.PressedRefresh())
              .children(m(msg`${{ error }} Click to retry.`))
          : null,
        model.notice !== null
          ? h.div
              .attr("role", "status")
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(model.notice)
          : null,
        searchTruncated && !searching
          ? h.div
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(m(msg("More matches available. Refine your search.")))
          : null,
        (rootLoading || searching) && rows.length === 0
          ? h.div
              .attr("role", "status")
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(m(msg("Loading files…")))
          : null,
        noMatches && !searching
          ? h.div
              .attr("role", "status")
              .class("px-3 py-4 text-xs text-muted-foreground")
              .children(m(msg("No matching files.")))
          : null,
        props.cwd.length === 0
          ? Empty(h, {
              size: "compact",
              title: m(msg("No project open")),
              description: m(msg("Files are only available when a project is open.")),
            })
          : h.div
              .class("flex min-h-0 flex-1 flex-col")
              .on(
                "keydown",
                ({ key, editable }) =>
                  !editable &&
                  (key === "ArrowDown" ||
                    key === "ArrowUp" ||
                    key === "ArrowLeft" ||
                    key === "ArrowRight" ||
                    key === "Home" ||
                    key === "End")
                    ? FileBrowserMessage.PressedTreeKey({ key })
                    : undefined,
                { preventDefault: true },
              )
              .children(
                VirtualListUi.Root(h, {
                  props: {
                    count: rows.length,
                    itemSize: 24,
                    initialCount: 80,
                    overscan: 10,
                    keys: rows.map((entry) => entry.entry.path),
                    dataset: searchResults === null ? "tree" : "search",
                    ...(model.scrollRequest > 0 && model.scrollPath.length > 0
                      ? {
                          scrollTo: {
                            target: VirtualListUi.ScrollTarget.Key({ key: model.scrollPath }),
                            align: "nearest" as const,
                            id: model.scrollRequest,
                          },
                        }
                      : model.restoredOffset > 0 && searchResults === null
                        ? {
                            scrollTo: {
                              target: VirtualListUi.ScrollTarget.Offset({
                                offset: model.restoredOffset,
                              }),
                              id: "restored",
                            },
                          }
                        : {}),
                  },
                  onEmit: ({ offset, scrolling }) =>
                    scrolling || searchResults !== null
                      ? undefined
                      : FileBrowserMessage.ScrolledTree({ offset }),
                  view: (virtualList) =>
                    virtualList
                      .viewport(
                        h.div
                          .attr("role", "tree")
                          .attr("aria-label", m(msg`${{ projectName: props.projectName }} files`))
                          .class("min-h-0 flex-1 overflow-y-auto px-4 pb-1")
                          .on("dblclick", () => FileBrowserMessage.DoubleClickedTree()),
                      )
                      .children(
                        virtualList.list(h.div.attr("role", "none")).children(
                          virtualList.items.map((index) =>
                            virtualList
                              .item({
                                element: h.div.key(rows[index]!.entry.path).attr("role", "none"),
                                index,
                              })
                              .children(row(index)),
                          ),
                        ),
                      ),
                }),
              ),
        menu !== null
          ? Menu.Root(h, {
              key: `row-menu:${menu.path}`,
              props: {
                open: true,
                items: menuItems,
                anchor: { x: menu.x, y: menu.y, width: 0, height: 0 },
                side: "bottom",
                align: "start",
              },
              onEmit: Menu.events(h, {
                onClose: () => FileBrowserMessage.DismissedRowMenu(),
                onPick: (value) => FileBrowserMessage.PickedRowMenuItem({ value }),
              }),
              view: (rowMenu) =>
                Menu.Popup(h, rowMenu)
                  .attr("aria-label", m(msg`${{ path: menu.path }} actions`))
                  .children(
                    menuItems.map((item) =>
                      item.value === "open-with"
                        ? openWithMenu(rowMenu)
                        : Menu.Item(h, rowMenu, { value: item.value })
                            .key(item.value)
                            .children(menuIcon(item.value), item.label),
                    ),
                  ),
            })
          : null,
      );
  },
});

export const FileBrowser = FileBrowserNoDeps.pipe(
  Component.provide(Layer.mergeAll(ListDirectory.layer, SearchEntries.layer, RefreshFiles.layer)),
  Component.provide(
    Layer.mergeAll(OpenFileInEditor.layer, DownloadWorkspaceFile.layer, CopyFile.layer),
  ),
  Component.provide(LiveClientHostEnvironment.layer),
);
