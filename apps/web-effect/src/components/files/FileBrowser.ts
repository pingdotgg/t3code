import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { EDITORS, EditorId, EnvironmentId, FileManagerRevealKind } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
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
import { storedJson } from "../../lib/storage.ts";
import { CopyText } from "../panel/clipboard.ts";
import { OpenFileInEditor } from "./fileActions.ts";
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
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ListDirectory } from "../../queries/ListDirectory.ts";
import { SearchEntries } from "../../queries/SearchEntries.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeFileMenuItems } from "../desktop/menus/fileMenu.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";

/** What apps/web's composer accepts as a dropped file mention. */
export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export const FileBrowserProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  projectName: Schema.String,
  /** The file shown in the panel's active file tab, highlighted in the tree. */
  selectedPath: Schema.String,
  editor: EditorId,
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
  tooltip: OpenTooltip,
});
export type FileBrowserModel = typeof FileBrowserModel.Type;

export const FileBrowserMessage = UiSchema.TaggedEnum({
  /** Folders whose listing just arrived, and expanded folders that could not be read. */
  ChangedListings: { listed: Schema.Array(Schema.String), failed: Schema.Array(Schema.String) },
  PressedRefresh: {},
  RequestedReveal: { path: Schema.String },
  PressedRow: { path: Schema.String, kind: Schema.Literals(["file", "directory"]) },
  ToggledAllFolders: {},
  UpdatedSearch: { value: Schema.String },
  PressedEscapeInSearch: {},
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
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type FileBrowserMessage = typeof FileBrowserMessage.Type;

export const FileBrowserEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { path: Schema.String },
  /** "Add to prompt" from the row menu; dragging a row carries the same mention. */
  RequestedMention: { path: Schema.String },
});
export type FileBrowserEvents = typeof FileBrowserEvents.Type;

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

const storedExpanded = (cwd: string) =>
  storedJson(`t3code.effect.fileTree.expanded.${cwd}`, Schema.Array(Schema.String));

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

// apps/web's file context menu, then the tree's own mention actions.
const rowMenuItems = (model: Pick<FileBrowserModel, "editors" | "revealKind">, m: M) => {
  const revealLabel =
    model.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : model.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    ...(model.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg({ context: "verb, opens a file" })`Open`) }]
      : []),
    ...(model.revealKind !== null ? [{ value: "reveal-in-folder", label: revealLabel }] : []),
    ...(model.editors.some((id) => id !== "file-manager")
      ? [{ value: "open-with", label: m(msg("Open with")) }]
      : []),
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

const treeData = (queries: {
  readonly dirs: ReadonlyArray<{
    readonly args: { readonly directoryPath: string };
    readonly result: Listing;
  }>;
  readonly search: Listing;
}): TreeData => ({
  listings: new Map(queries.dirs.map(({ args, result }) => [args.directoryPath, result])),
  search: queries.search,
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
      rows.push({ entry, depth, label: entry.path.split("/").at(-1) ?? entry.path });
      if (entry.kind === "directory" && model.expanded[entry.path] === true) {
        walk(entry.path, depth + 1);
      }
    }
  };
  walk("", 0);
  return rows;
}

const loadedFolders = (data: TreeData) =>
  [...data.listings.keys()].flatMap(
    (directory) =>
      entriesOf(data, directory)
        ?.filter((entry) => entry.kind === "directory")
        .map((entry) => entry.path) ?? [],
  );

/** apps/web's toggle: collapses only once every loaded folder is open, else opens them all. */
const allFoldersExpanded = (model: FileBrowserModel, data: TreeData) => {
  const folders = loadedFolders(data);
  return folders.length > 0 && folders.every((path) => model.expanded[path] === true);
};

const expandedList = (expanded: Readonly<Record<string, boolean>>) =>
  Object.keys(expanded).filter((path) => expanded[path] === true);

const focusRow = (path: string) =>
  HtmlCommand.focus(TreeRow.at(path), ({ found }) =>
    found ? Component.noop : FileBrowserMessage.MissedRowFocus({ path }),
  );

export const FileBrowserNoDeps = Html.component({
  name: "FileBrowser",
  props: FileBrowserProps,
  model: FileBrowserModel,
  message: FileBrowserMessage,
  events: FileBrowserEvents,
  reads: { i18n: I18n },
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
    search: {
      query: SearchEntries,
      debounce: "200 millis",
      args: ({ model, props }) => {
        const query = model.search.trim();
        return query.length === 0 || props.cwd.length === 0
          ? undefined
          : { environmentId: props.environmentId, cwd: props.cwd, query };
      },
    },
  },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      expanded: Object.fromEntries(
        storedExpanded($.props.cwd)
          .readOr([])
          .map((path) => [path, true]),
      ),
      search: "",
      menu: null,
      openWithOpen: false,
      editors: [],
      revealKind: null,
      notice: null,
      focusedPath: "",
      scrollPath: "",
      scrollRequest: 0,
      revealPending: "",
      tooltip: null,
    }),
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    ChangedListings: ($, { listed, failed }) => {
      const closed = $.evolve({
        expanded: (prev) =>
          failed.length === 0
            ? prev
            : { ...prev, ...Object.fromEntries(failed.map((path) => [path, false])) },
      });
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
    // apps/web reveals the open file in the explorer: its folders open and it scrolls into view.
    RequestedReveal: ($, { path: requested }) => {
      // A trailing slash names a folder: it opens too, and its own row is the one shown.
      const folder = requested.endsWith("/");
      const path = folder ? requested.replace(/\/+$/, "") : requested;
      const ancestors = folder ? [...ancestorsOf(path), path] : ancestorsOf(path);
      const expanded = {
        ...$.model.expanded,
        ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
      };
      const ready = entriesOf(treeData($.queries), parentOf(path)) !== undefined;
      return $.evolve({
        expanded,
        revealPending: ready ? "" : path,
        ...(ready ? { scrollPath: path, scrollRequest: $.model.scrollRequest + 1 } : {}),
      });
    },
    PressedRefresh: ($) =>
      $.run(
        RefreshFiles.make({
          environmentId: $.props.environmentId,
          cwd: $.props.cwd,
          directories: ["", ...expandedList($.model.expanded)],
          query: $.model.search.trim(),
        }),
      ),
    PressedRow: ($, { path, kind }) => {
      if (kind === "file") return $.emit(FileBrowserEvents.RequestedOpenFile({ path }));
      if (searchResultsOf($.model, treeData($.queries)) !== null) {
        // A folder picked from search results opens in the tree.
        const ancestors = path
          .split("/")
          .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
        const expanded = {
          ...$.model.expanded,
          ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
        };
        return $.evolve({ expanded, search: "" }).run(
          storedExpanded($.props.cwd).save(expandedList(expanded)),
        );
      }
      const expanded = { ...$.model.expanded, [path]: $.model.expanded[path] !== true };
      return $.evolve({ expanded, focusedPath: path }).run(
        storedExpanded($.props.cwd).save(expandedList(expanded)),
      );
    },
    ToggledAllFolders: ($) => {
      const data = treeData($.queries);
      if (allFoldersExpanded($.model, data)) {
        return $.evolve({ expanded: {} }).run(storedExpanded($.props.cwd).save([]));
      }
      const folders = loadedFolders(data);
      return $.evolve({
        expanded: Object.fromEntries(folders.map((path) => [path, true])),
      }).run(storedExpanded($.props.cwd).save(folders));
    },
    UpdatedSearch: ($, { value }) => $.evolve({ search: value }),
    PressedEscapeInSearch: ($) => $.evolve({ search: "" }),
    PressedFindShortcut: ($) =>
      $.run(HtmlCommand.Focus.make({ ref: SearchInput }).pipe(Command.asNoop)),
    OpenedRowMenu: ($, menu) =>
      $.evolve({ menu, openWithOpen: false }).run(
        ...nativeMenu(
          nativeFileMenuItems(
            rowMenuItems($.model, messagesFor($.reads.i18n.locale)),
            $.model.editors,
          ),
          menu,
          (value) =>
            value === null
              ? FileBrowserMessage.DismissedRowMenu()
              : FileBrowserMessage.PickedRowMenuItem({ value }),
        ),
      ),
    DismissedRowMenu: ($) => $.evolve({ menu: null, openWithOpen: false }),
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
        return step.emit(FileBrowserEvents.RequestedMention({ path: menu.path }));
      if (value === "copy-mention") {
        return step
          .evolve({ notice: messagesFor($.reads.i18n.locale)(msg("Copied")) })
          .run(CopyText.make({ text: serializeComposerFileLink(menu.path) }));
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
      const rows = visibleRows($.model, treeData($.queries));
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
        const expanded = { ...$.model.expanded, [path]: open };
        return $.evolve({ expanded }).run(storedExpanded($.props.cwd).save(expandedList(expanded)));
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
          const parent = current.path.includes("/")
            ? current.path.slice(0, current.path.lastIndexOf("/"))
            : "";
          const parentIndex = rows.findIndex((row) => row.entry.path === parent);
          return parentIndex === -1 ? $ : moveTo(parentIndex);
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
    props.selectedPath.length > 0 &&
      Subscription.make(
        `reveal:${props.selectedPath}`,
        Stream.make(FileBrowserMessage.RequestedReveal({ path: props.selectedPath })),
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
    const data = treeData(h.queries);
    const rows = visibleRows(model, data);
    const root = data.listings.get("");
    const rootEntries = entriesOf(data, "");
    const refreshing = root !== undefined && AsyncResult.isWaiting(root);
    const rootLoading = root !== undefined && AsyncResult.isInitial(root) && root.waiting;
    const allExpanded = allFoldersExpanded(model, data);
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
    const tabStop = rows.some((row) => row.entry.path === model.focusedPath)
      ? model.focusedPath
      : (rows[0]?.entry.path ?? "");

    const row = (index: number) => {
      const { entry, depth, label } = rows[index]!;
      const isDirectory = entry.kind === "directory";
      // A filtered tree shows every match's folders open.
      const expanded = searchResults !== null || model.expanded[entry.path] === true;
      const selected = entry.path === props.selectedPath.replace(/\/+$/, "");
      const listing = data.listings.get(entry.path);
      const loading = isDirectory && listing !== undefined && AsyncResult.isInitial(listing);
      return (
        PlainButton(h, {
          onPress: FileBrowserMessage.PressedRow({ path: entry.path, kind: entry.kind }),
        })
          .ref(TreeRow.at(entry.path))
          .attr("role", "treeitem")
          .attr("aria-label", entry.path)
          .attr("aria-selected", selected ? "true" : "false")
          .attr("aria-expanded", isDirectory ? (expanded ? "true" : "false") : undefined)
          .attr("aria-level", String(depth + 1))
          .attr("tabindex", entry.path === tabStop ? "0" : "-1")
          .attr("data-tree-path", entry.path)
          .attr("title", entry.path)
          .class(
            "flex h-6 w-full cursor-pointer items-center gap-[0.3rem] rounded-md pr-2 text-left text-xs text-foreground outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-selected:bg-accent",
            entry.ignored ? "opacity-55" : "",
          )
          // Pierre's tree as apps/web draws it: 24px rows inset 16px, 18.7px a level.
          .style({ paddingLeft: `${6.4 + depth * 18.7}px` })
          .draggable({ [COMPOSER_MENTION_DRAG_TYPE]: serializeComposerFileLink(entry.path) })
          .on("focus", () => FileBrowserMessage.FocusedRow({ path: entry.path }))
          .on(
            "contextmenu",
            ({ x, y }) =>
              FileBrowserMessage.OpenedRowMenu({ path: entry.path, kind: entry.kind, x, y }),
            { preventDefault: true },
          )
          .children(
            // Folders show only their chevron; files their type icon, in the same 16px slot.
            isDirectory
              ? h.span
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
    const menuItems = rowMenuItems(model, m);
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
      .on(
        "keydown",
        ({ key, meta, ctrl, alt, shift }) =>
          (meta || ctrl) && !alt && !shift && key.toLowerCase() === "f"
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
                  .attr("type", "search")
                  .attr("name", "project-files-search")
                  .attr("aria-label", m(msg`Search ${{ projectName: props.projectName }} files`))
                  .attr("placeholder", m(msg("Search files")))
                  .attr("data-workspace-focus-default", "")
                  .class(
                    "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder [&::-webkit-search-cancel-button]:appearance-none",
                  )
                  .value(model.search)
                  .on("input", ({ value }) => FileBrowserMessage.UpdatedSearch({ value }))
                  .on("keydown", ({ key }) =>
                    key === "Escape" ? FileBrowserMessage.PressedEscapeInSearch() : undefined,
                  ),
              ),
            hasFolders
              ? IconButton(h, tips, {
                  id: "toggle-folders",
                  label: allExpanded
                    ? m(msg("Collapse all folders"))
                    : m(msg("Expand all folders")),
                  onPress: FileBrowserMessage.ToggledAllFolders(),
                  variant: "ghost",
                  size: "icon-xs",
                  children: LucideIcon(h, allExpanded ? ChevronsDownUp : ChevronsUpDown, {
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
                      : {}),
                  },
                  view: (virtualList) =>
                    virtualList
                      .viewport(
                        h.div
                          .attr("role", "tree")
                          .attr("aria-label", m(msg`${{ projectName: props.projectName }} files`))
                          .class("min-h-0 flex-1 overflow-y-auto px-4 pb-1"),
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
        menu !== null && !isElectron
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
  Component.provide(ShowNativeMenu.layer),
  Component.provide(Layer.mergeAll(ListDirectory.layer, SearchEntries.layer, RefreshFiles.layer)),
  Component.provide(OpenFileInEditor.layer),
);
