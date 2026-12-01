import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { EDITORS, EditorId, FileManagerRevealKind } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import type { MFunctionType } from "gt-i18n/types";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { cachedThenFresh } from "../panel/diffQueries.ts";
import * as FileQueries from "./fileQueries.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { FocusTreeRow } from "./treeFocus.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeFileMenuItems } from "../desktop/menus/fileMenu.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";

/** What apps/web's composer accepts as a dropped file mention. */
export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export const FileBrowserProps = Schema.Struct({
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
  entriesByDir: Schema.Record(Schema.String, Schema.Array(FilesApi.WorkspaceEntry)),
  truncatedDirs: Schema.Record(Schema.String, Schema.Boolean),
  loadingDirs: Schema.Record(Schema.String, Schema.Boolean),
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  error: Schema.NullOr(Schema.String),
  search: Schema.String,
  searchResults: Schema.NullOr(Schema.Array(FilesApi.WorkspaceEntry)),
  searchTruncated: Schema.Boolean,
  searching: Schema.Boolean,
  menu: Schema.NullOr(RowMenu),
  openWithOpen: Schema.Boolean,
  /** What the server can open files with; empty until its config arrives. */
  editors: Schema.Array(EditorId),
  revealKind: Schema.NullOr(FileManagerRevealKind),
  notice: Schema.NullOr(Schema.String),
  /** The keyboard cursor: the row that holds the tree's single tab stop. */
  focusedPath: Schema.String,
  focusRequest: Schema.Number,
  /** The row the list scrolls to, and a counter that asks again (focus moves and reveals). */
  scrollPath: Schema.String,
  scrollRequest: Schema.Number,
  /** The selected file waiting for its folders to load before it scrolls into view. */
  revealPending: Schema.String,
  tooltip: OpenTooltip,
});
export type FileBrowserModel = typeof FileBrowserModel.Type;

export const FileBrowserMessage = UiSchema.TaggedEnum({
  SucceededListEntries: {
    directoryPath: Schema.String,
    entries: Schema.Array(FilesApi.WorkspaceEntry),
    truncated: Schema.Boolean,
  },
  FailedListEntries: { directoryPath: Schema.String, message: Schema.String },
  PressedRefresh: {},
  RequestedReveal: { path: Schema.String },
  PressedRow: { path: Schema.String, kind: Schema.Literals(["file", "directory"]) },
  ToggledAllFolders: {},
  UpdatedSearch: { value: Schema.String },
  PressedEscapeInSearch: {},
  PressedFindShortcut: {},
  SucceededSearchEntries: {
    query: Schema.String,
    entries: Schema.Array(FilesApi.WorkspaceEntry),
    truncated: Schema.Boolean,
  },
  FailedSearchEntries: { query: Schema.String, message: Schema.String },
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

class ListEntries extends Command.Service<ListEntries>()("t3/files/ListEntries", {
  /** `refresh` skips the cached listing. */
  args: { cwd: Schema.String, directoryPath: Schema.String, refresh: Schema.Boolean },
  success: FileBrowserMessage,
  stream: true,
  group: ["directoryPath"],
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<FileQueries.FileQueries | Query.Cache>();
      return ({ refresh, ...args }) =>
        (refresh
          ? Stream.fromEffect(
              Effect.andThen(
                FileQueries.ListDirectoryQuery.invalidate(args),
                FileQueries.ListDirectoryQuery.get(args),
              ),
            )
          : cachedThenFresh(
              FileQueries.ListDirectoryQuery.peek(args),
              FileQueries.ListDirectoryQuery.get(args),
            )
        ).pipe(
          Stream.map(({ entries, truncated }) =>
            FileBrowserMessage.SucceededListEntries({
              directoryPath: args.directoryPath,
              entries: [...entries],
              truncated,
            }),
          ),
          Stream.catch((error) =>
            Stream.succeed(
              FileBrowserMessage.FailedListEntries({
                directoryPath: args.directoryPath,
                message: FilesApi.filesErrorText(error),
              }),
            ),
          ),
          Stream.provideContext(context),
        );
    }),
  );
}

class SearchEntries extends Command.Service<SearchEntries>()("t3/files/SearchEntries", {
  args: { cwd: Schema.String, query: Schema.String },
  success: FileBrowserMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ cwd, query }) =>
        files.searchEntries({ cwd, query }).pipe(
          Effect.match({
            onSuccess: ({ entries, truncated }) =>
              FileBrowserMessage.SucceededSearchEntries({
                query,
                entries: [...entries],
                truncated,
              }),
            onFailure: (error) =>
              FileBrowserMessage.FailedSearchEntries({
                query,
                message: FilesApi.filesErrorText(error),
              }),
          }),
        );
    }),
  );
}

const storedExpanded = (cwd: string) =>
  storedJson(`t3code.effect.fileTree.expanded.${cwd}`, Schema.Array(Schema.String));

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

// apps/web's file context menu, then the tree's own mention actions.
const rowMenuItems = (
  model: Pick<FileBrowserModel, "editors" | "revealKind">,
  m: MFunctionType,
) => {
  const revealLabel =
    model.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : model.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    ...(model.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg("Open", { $context: "verb, opens a file" })) }]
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

function visibleRows(model: FileBrowserModel): ReadonlyArray<Row> {
  if (model.searchResults !== null) return searchRows(model.searchResults);
  const rows: Array<Row> = [];
  const walk = (directory: string, depth: number) => {
    const entries = model.entriesByDir[directory];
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

/** Expands or collapses one folder, loading its entries the first time it opens. */
function folderToggle(model: FileBrowserModel, cwd: string, path: string, open: boolean) {
  const expanded = { ...model.expanded, [path]: open };
  const load = open && !model.entriesByDir[path];
  return {
    expanded,
    loadingDirs: load ? { ...model.loadingDirs, [path]: true } : model.loadingDirs,
    commands: [
      storedExpanded(cwd).save(expandedList(expanded)),
      ...(load ? [ListEntries.make({ cwd, directoryPath: path, refresh: false })] : []),
    ],
  };
}

/** apps/web's toggle: collapses only once every loaded folder is open, else opens them all. */
const allFoldersExpanded = (model: FileBrowserModel) => {
  const folders = Object.values(model.entriesByDir)
    .flat()
    .filter((entry) => entry.kind === "directory");
  return folders.length > 0 && folders.every((entry) => model.expanded[entry.path] === true);
};

const expandedList = (expanded: Readonly<Record<string, boolean>>) =>
  Object.keys(expanded).filter((path) => expanded[path] === true);

export const FileBrowserNoDeps = Html.component({
  name: "FileBrowser",
  props: FileBrowserProps,
  model: FileBrowserModel,
  message: FileBrowserMessage,
  events: FileBrowserEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => {
    const stored = storedExpanded($.props.cwd).readOr([]);
    const expanded = Object.fromEntries(stored.map((path) => [path, true]));
    const directories = ["", ...stored];
    const step = $.set({
      entriesByDir: {},
      truncatedDirs: {},
      loadingDirs: Object.fromEntries(directories.map((path) => [path, true])),
      expanded,
      error: null,
      search: "",
      searchResults: null,
      searchTruncated: false,
      searching: false,
      menu: null,
      openWithOpen: false,
      editors: [],
      revealKind: null,
      notice: null,
      focusedPath: "",
      focusRequest: 0,
      scrollPath: "",
      scrollRequest: 0,
      revealPending: "",
      tooltip: null,
    });
    if ($.props.cwd.length === 0) return step;
    return step.run(
      ...directories.map((directoryPath) =>
        ListEntries.make({ cwd: $.props.cwd, directoryPath, refresh: false }),
      ),
    );
  },
  update: {
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    SucceededListEntries: ($, { directoryPath, entries, truncated }) => {
      const loaded = $.evolve({
        entriesByDir: (prev) => ({ ...prev, [directoryPath]: [...entries].sort(compareEntries) }),
        truncatedDirs: (prev) => ({ ...prev, [directoryPath]: truncated }),
        loadingDirs: (prev) => ({ ...prev, [directoryPath]: false }),
        error: null,
      });
      const pending = $.model.revealPending;
      // The revealed file's row exists once its folder has loaded; scroll to it then.
      return pending.length > 0 && parentOf(pending) === directoryPath
        ? loaded.evolve({
            revealPending: "",
            scrollPath: pending,
            scrollRequest: (n) => n + 1,
          })
        : loaded;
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
      const missing = ancestors.filter(
        (ancestor) => !$.model.entriesByDir[ancestor] && $.model.loadingDirs[ancestor] !== true,
      );
      const ready = $.model.entriesByDir[parentOf(path)] !== undefined;
      return $.evolve({
        expanded,
        loadingDirs: (prev) => ({
          ...prev,
          ...Object.fromEntries(missing.map((ancestor) => [ancestor, true])),
        }),
        revealPending: ready ? "" : path,
        ...(ready ? { scrollPath: path, scrollRequest: $.model.scrollRequest + 1 } : {}),
      }).run(
        ...missing.map((directoryPath) =>
          ListEntries.make({ cwd: $.props.cwd, directoryPath, refresh: false }),
        ),
      );
    },
    FailedListEntries: ($, { directoryPath, message }) =>
      $.evolve({
        loadingDirs: (prev) => ({ ...prev, [directoryPath]: false }),
        // A folder that vanished since it was saved as expanded is not an error.
        ...(directoryPath === "" ? { error: message } : {}),
        expanded: (prev) => ({ ...prev, [directoryPath]: false }),
      }),
    PressedRefresh: ($) => {
      const directories = ["", ...expandedList($.model.expanded)];
      const step = $.evolve({
        error: null,
        loadingDirs: Object.fromEntries(directories.map((path) => [path, true])),
      });
      const refreshed = step.run(
        ...directories.map((directoryPath) =>
          ListEntries.make({ cwd: $.props.cwd, directoryPath, refresh: true }),
        ),
      );
      return $.model.search.trim().length > 0
        ? refreshed.run(SearchEntries.make({ cwd: $.props.cwd, query: $.model.search.trim() }))
        : refreshed;
    },
    PressedRow: ($, { path, kind }) => {
      if (kind === "file") return $.emit(FileBrowserEvents.RequestedOpenFile({ path }));
      if ($.model.searchResults !== null) {
        // A folder picked from search results opens in the tree.
        const ancestors = path
          .split("/")
          .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
        const expanded = {
          ...$.model.expanded,
          ...Object.fromEntries(ancestors.map((ancestor) => [ancestor, true])),
        };
        const missing = ancestors.filter((ancestor) => !$.model.entriesByDir[ancestor]);
        return $.evolve({ expanded, search: "", searchResults: null, searching: false })
          .run(
            ...missing.map((directoryPath) =>
              ListEntries.make({ cwd: $.props.cwd, directoryPath, refresh: false }),
            ),
          )
          .run(storedExpanded($.props.cwd).save(expandedList(expanded)));
      }
      const toggle = folderToggle($.model, $.props.cwd, path, $.model.expanded[path] !== true);
      return $.evolve({
        expanded: toggle.expanded,
        loadingDirs: toggle.loadingDirs,
        focusedPath: path,
      }).run(...toggle.commands);
    },
    ToggledAllFolders: ($) => {
      if (allFoldersExpanded($.model)) {
        return $.evolve({ expanded: {} }).run(storedExpanded($.props.cwd).save([]));
      }
      const loadedFolders = Object.values($.model.entriesByDir)
        .flat()
        .filter((entry) => entry.kind === "directory")
        .map((entry) => entry.path);
      const expanded = Object.fromEntries(loadedFolders.map((path) => [path, true]));
      return $.evolve({ expanded }).run(
        storedExpanded($.props.cwd).save(loadedFolders),
        ...loadedFolders
          .filter((path) => !$.model.entriesByDir[path])
          .map((directoryPath) =>
            ListEntries.make({ cwd: $.props.cwd, directoryPath, refresh: false }),
          ),
      );
    },
    UpdatedSearch: ($, { value }) => {
      const query = value.trim();
      if (query.length === 0) {
        return $.evolve({ search: value, searchResults: null, searching: false });
      }
      return $.evolve({ search: value, searching: true }).run(
        SearchEntries.make({ cwd: $.props.cwd, query }),
      );
    },
    PressedEscapeInSearch: ($) => $.evolve({ search: "", searchResults: null, searching: false }),
    PressedFindShortcut: ($) =>
      $.run(HtmlCommand.Focus.make({ ref: SearchInput }).pipe(Command.asNoop)),
    SucceededSearchEntries: ($, { query, entries, truncated }) =>
      query === $.model.search.trim()
        ? $.evolve({
            // The server ranks loosely; the tree keeps paths that hold the query, as apps/web's.
            searchResults: entries.filter((entry) =>
              entry.path.toLowerCase().includes(query.toLowerCase()),
            ),
            searchTruncated: truncated,
            searching: false,
            error: null,
          })
        : $.model,
    FailedSearchEntries: ($, { query, message }) =>
      query === $.model.search.trim() ? $.evolve({ searching: false, error: message }) : $.model,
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
          .evolve({ notice: messagesFor($.reads.i18n.locale)(msg("Copied mention")) })
          .run(CopyText.make({ text: serializeComposerFileLink(menu.path) }));
      }
      const editor = $.model.editors.find((id) => `editor:${id}` === value);
      return editor ? open(editor, false) : step;
    },
    FocusedRow: ($, { path }) =>
      path === $.model.focusedPath ? $.model : $.evolve({ focusedPath: path }),
    PressedTreeKey: ($, { key }) => {
      const rows = visibleRows($.model);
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
          focusRequest: (n) => n + 1,
          scrollPath: next,
          scrollRequest: (n) => n + 1,
        });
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
          if ($.model.expanded[current.path] === true) return moveTo(index + 1);
          {
            const toggle = folderToggle($.model, $.props.cwd, current.path, true);
            return $.evolve({ expanded: toggle.expanded, loadingDirs: toggle.loadingDirs }).run(
              ...toggle.commands,
            );
          }
        case "ArrowLeft": {
          if (current.kind === "directory" && $.model.expanded[current.path] === true) {
            {
              const toggle = folderToggle($.model, $.props.cwd, current.path, false);
              return $.evolve({ expanded: toggle.expanded, loadingDirs: toggle.loadingDirs }).run(
                ...toggle.commands,
              );
            }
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
    const rows = visibleRows(model);
    const rootLoading = model.loadingDirs[""] === true && !model.entriesByDir[""];
    const allExpanded = allFoldersExpanded(model);
    const hasFolders = (model.entriesByDir[""] ?? []).some((entry) => entry.kind === "directory");
    const searchActive = model.search.trim().length > 0;
    const noMatches = searchActive && model.searchResults !== null && rows.length === 0;
    const tabStop = rows.some((row) => row.entry.path === model.focusedPath)
      ? model.focusedPath
      : (rows[0]?.entry.path ?? "");

    const row = (index: number) => {
      const { entry, depth, label } = rows[index]!;
      const isDirectory = entry.kind === "directory";
      // A filtered tree shows every match's folders open.
      const expanded = model.searchResults !== null || model.expanded[entry.path] === true;
      const selected = entry.path === props.selectedPath.replace(/\/+$/, "");
      const loading = isDirectory && model.loadingDirs[entry.path] === true;
      return (
        PlainButton(h, {
          onPress: FileBrowserMessage.PressedRow({ path: entry.path, kind: entry.kind }),
        })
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
              tooltip:
                model.loadingDirs[""] === true ? m(msg("Refreshing…")) : m(msg("Refresh files")),
              onPress: FileBrowserMessage.PressedRefresh(),
              variant: "ghost",
              size: "icon-xs",
              children:
                model.loadingDirs[""] === true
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
                  .attr(
                    "aria-label",
                    m(msg("Search {projectName} files", { projectName: props.projectName })),
                  )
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
        model.error !== null
          ? h.button
              .attr("type", "button")
              .class("p-4 text-left text-xs leading-relaxed text-destructive")
              .on("click", () => FileBrowserMessage.PressedRefresh())
              .children(m(msg("{error} Click to retry.", { error: model.error })))
          : null,
        model.notice !== null
          ? h.div
              .attr("role", "status")
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(model.notice)
          : null,
        searchActive && model.searchTruncated && !model.searching
          ? h.div
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(m(msg("More matches available. Refine your search.")))
          : null,
        (rootLoading || model.searching) && rows.length === 0
          ? h.div
              .attr("role", "status")
              .class("px-3 py-1 text-xs text-muted-foreground")
              .children(m(msg("Loading files…")))
          : null,
        noMatches && !model.searching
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
              .onMount(FocusTreeRow({ path: model.focusedPath, request: model.focusRequest }))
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
                    dataset: model.searchResults === null ? "tree" : "search",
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
                          .attr(
                            "aria-label",
                            m(msg("{projectName} files", { projectName: props.projectName })),
                          )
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
                  .attr("aria-label", m(msg("{path} actions", { path: menu.path })))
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
  Component.provide(ListEntries.layer.pipe(Layer.provide(FileQueries.layer))),
  Component.provide(SearchEntries.layer),
  Component.provide(OpenFileInEditor.layer),
);
