import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import {
  buildRemoteOpenUrl,
  DEFAULT_CLIENT_SETTINGS,
  EDITORS,
  EditorId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { binaryPreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  keybindingsOf,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../lib/keybindings.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { isElectron } from "../../lib/desktop.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import { EditorIcon, MENU_EDITOR_ICON } from "../editorIcons.ts";
import { storedJson } from "../../lib/storage.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  FolderTree,
  MessageCircle,
  Table2,
  TextWrap,
  Trash2,
} from "lucide";

import {
  Alert,
  AlertDescription,
  Button,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Spinner,
  Textarea,
} from "../../ui/index.ts";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { ReadFile } from "../../queries/ReadFile.ts";
import { Icons } from "../Icons.ts";
import {
  AddReviewComment,
  DraftReviewComments,
  RemoveReviewComment,
  threadReviewCommentsKey,
} from "../composer/reviewComments.ts";
import { buildFileReviewComment, reviewCommentRangeText } from "../panel/reviewCommentContext.ts";
import {
  closedTooltip,
  IconButton,
  IconToggle,
  OpenTooltip,
  SUBHEADER_CLASS,
  type Tips,
  WithTooltip,
} from "../panel/chrome.ts";
import { ResizeHandle } from "../panel/resize.ts";
import { CopyText } from "../panel/clipboard.ts";
import { FileBreadcrumbs } from "./FileBreadcrumbs.ts";
import { FileBrowser } from "./FileBrowser.ts";
import { FileSaveActions } from "./FileSaveActions.ts";
import { isMarkdownPath, OpenFileInEditor, workspaceHostPath } from "./fileActions.ts";
import {
  GetRemoteCapableEditors,
  LiveRemoteOpen,
  OpenRemoteEditorUrl,
  type RemoteOpenState,
  storedRemoteOpenHintSeen,
} from "./remoteOpen.ts";
import { GetFileWriteAccess } from "./fileAccess.ts";
import { fileReadErrorView } from "./fileReadError.ts";
import { FileSaves, FileSaveStatus } from "./fileSaves.ts";
import {
  FILE_CONTENT_ATTRIBUTE,
  FILE_CONTENT_FOCUS_ATTRIBUTE,
  RenderEditableFile,
} from "./editableFile.ts";
import { editorIconOptions, isWindowsPlatform } from "./editorIcons.ts";
import {
  contentKey,
  HtmlPage,
  MermaidFilePreview,
  PdfPage,
  FontPreview,
  isFontPath,
  prefersRendered,
  renderedKindOf,
  saveRendered,
  renderedToggleLabel as renderedToggleLabelOf,
} from "./richPreview.ts";
import { MediaFilePreview } from "./MediaFilePreview.ts";
import { NotebookPreview } from "./NotebookPreview.ts";
import { PreviewImage } from "./PreviewImage.ts";
import { SurfaceFailure, SurfaceLoading, UnsupportedFile } from "./previewShared.ts";

export const FilePreviewProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  projectName: Schema.String,
  relativePath: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  editor: EditorId,
  /** 1-based line to scroll to, or 0. */
  revealLine: Schema.Number,
  explorerOpen: Schema.Boolean,
  commentable: Schema.Boolean,
  /** Signs media URLs against the thread's workspace; empty for a draft workspace. */
  threadId: Schema.optional(ThreadId),
  /** The panel's shown tab: only it answers the open-in-editor shortcut. True when left out. */
  active: Schema.optional(Schema.Boolean),
});
export type FilePreviewProps = typeof FilePreviewProps.Type;

const CommentDraft = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
  text: Schema.String,
});

export const FilePreviewModel = Schema.Struct({
  /** Signed URL for an image, video, audio or PDF preview, or a large text file's download. */
  mediaUrl: Schema.NullOr(Schema.String),
  /** Why the signed URL could not be made; a text file's read error is its query's. */
  urlError: Schema.NullOr(Schema.String),
  /** The client's word-wrap setting, and this tab's unsaved toggle of it, as apps/web's. */
  wordWrap: Schema.Boolean,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  showSource: Schema.Boolean,
  findOpen: Schema.Boolean,
  findQuery: Schema.String,
  activeMatch: Schema.Number,
  copied: Schema.Boolean,
  notice: Schema.NullOr(
    Schema.Struct({ text: Schema.String, tone: Schema.Literals(["success", "error"]) }),
  ),
  commentDraft: Schema.NullOr(CommentDraft),
  /** The file the editor was given: the first read, then each change on disk it took. */
  base: Schema.NullOr(Schema.String),
  /** The editor's text once the user typed, until a change on disk replaces it. */
  edited: Schema.NullOr(Schema.String),
  /** apps/web's save session: edits not yet written, and why the last write failed. */
  save: FileSaveStatus,
  /** The reveal line the user left the rendered view's source for; see `sourceShown`. */
  revealHandled: Schema.Number,
  /** apps/web's "Opened in …" announcement for screen readers. */
  announcement: Schema.String,
  /** apps/web's preferred editor, picked from the editors the server can open files with. */
  editor: EditorId,
  editorMenuOpen: Schema.Boolean,
  /** apps/web's "Opens over SSH" hint, shown until a remote link first opens. */
  remoteHintSeen: Schema.Boolean,
  tooltip: OpenTooltip,
  explorerWidth: Schema.Number,
});
export type FilePreviewModel = typeof FilePreviewModel.Type;

export const FilePreviewMessage = UiSchema.TaggedEnum({
  ReadFileContents: {},
  SucceededCreateFileUrl: { url: Schema.String },
  FailedCreateFileUrl: { message: Schema.String },
  PressedRetry: {},
  ToggledWrap: {},
  ChangedWordWrap: { wordWrap: Schema.Boolean },
  ToggledSource: {},
  PressedFindShortcut: {},
  PressedCloseFind: {},
  UpdatedFindQuery: { value: Schema.String },
  PressedFindKey: { key: Schema.String, shift: Schema.Boolean },
  PressedNextMatch: {},
  PressedPreviousMatch: {},
  FocusedFindInput: {},
  PressedCopyContents: {},
  PressedOpenInEditor: {},
  SucceededOpenInEditor: {},
  FailedOpenInEditor: { message: Schema.String },
  OpenedRemoteEditorUrl: { editor: EditorId, opened: Schema.Boolean },
  PressedToggleExplorer: {},
  OpenedEditorMenu: {},
  DismissedEditorMenu: {},
  PickedEditor: { value: Schema.String },
  PressedOpenFavoriteShortcut: {},
  RequestedOpenFileFromExplorer: { path: Schema.String },
  RequestedOpenPreviewFromExplorer: { path: Schema.String },
  RequestedMentionFromExplorer: { path: Schema.String },
  RequestedOpenFileFromBreadcrumbs: { path: Schema.String },
  RequestedNavigateFolderFromBreadcrumbs: { path: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  ResizedExplorer: { width: Schema.Number },
  PressedCommentGutter: { start: Schema.Number, end: Schema.Number },
  UpdatedComment: { text: Schema.String },
  PressedCancelComment: {},
  SubmittedComment: {},
  PressedRemoveComment: { id: Schema.String },
  EditedFile: { contents: Schema.String },
  ToggledMarkdownTask: { markerOffset: Schema.Number, checked: Schema.Boolean },
  ChangedSaveStatus: { status: FileSaveStatus },
  ChangedWriteAccess: { writable: Schema.Boolean },
});
export type FilePreviewMessage = typeof FilePreviewMessage.Type;

export const FilePreviewEvents = UiSchema.TaggedEnum({
  RequestedToggleExplorer: {},
  RequestedOpenFile: { path: Schema.String },
  /** "Add to prompt" from the explorer; dragging a row carries the same mention. */
  RequestedMention: { path: Schema.String },
  /** A breadcrumb folder pressed; "" is the workspace root. */
  RequestedRevealFolder: { path: Schema.String },
  /** apps/web's tab dirty dot: the file has edits not yet written. */
  ChangedPendingSave: { pending: Schema.Boolean },
});
export type FilePreviewEvents = typeof FilePreviewEvents.Type;

const FindInput = Html.ref("FilePreviewFind", "input");

// apps/web loads its archive, Office and large-text viewers on first use.
const BinaryPreview = Component.lazy("BinaryPreview", () =>
  import("./BinaryPreview.ts").then((module) => module.BinaryPreview),
);
const OpenXmlPreview = Component.lazy("OpenXmlPreview", () =>
  import("./OpenXmlPreview.ts").then((module) => module.OpenXmlPreview),
);
const OfficePreview = Component.lazy("OfficePreview", () =>
  import("./OfficePreview.ts").then((module) => module.OfficePreview),
);
const LargeTextPreview = Component.lazy("LargeTextPreview", () =>
  import("./LargeTextPreview.ts").then((module) => module.LargeTextPreview),
);

type PreviewKind =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "font"
  | "archive"
  | "sqlite"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub";

// Notebooks read their text and draw apps/web's notebook preview from it, not its worker's.
const documentKindOf = (path: string) => {
  const kind = officePreviewKind({ name: path });
  return kind === "ipynb" ? null : kind;
};

const isBinaryKind = (kind: PreviewKind) => kind === "archive" || kind === "sqlite";

export const previewKindOf = (path: string): PreviewKind =>
  documentKindOf(path) ??
  binaryPreviewKind({ name: path }) ??
  (/\.pdf$/i.test(path) ? "pdf" : isFontPath(path) ? "font" : (mediaKindFromPath(path) ?? "text"));

/** A text file past the 1 MB read limit, which apps/web loads in full from its URL. */
const isLargeText = (path: string, file: FilesApi.WorkspaceFileContents | null) =>
  file !== null && file.truncated && !file.binary && previewKindOf(path) === "text";

class CreateFileUrl extends Command.Service<CreateFileUrl>()("t3/files/CreateFileUrl", {
  args: {
    threadId: Schema.NullOr(ThreadId),
    cwd: Schema.String,
    relativePath: Schema.String,
    download: Schema.optional(Schema.Boolean),
  },
  success: FilePreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return (input) =>
        files.createFileUrl(input).pipe(
          Effect.match({
            onSuccess: (url) => FilePreviewMessage.SucceededCreateFileUrl({ url }),
            onFailure: (error) =>
              FilePreviewMessage.FailedCreateFileUrl({ message: FilesApi.filesErrorText(error) }),
          }),
        );
    }),
  );
}

/** The text file's tab read again: its Try again button. */
class RereadFile extends Command.Service<RereadFile>()("t3/files/RereadFile", {
  args: ReadFile.args,
  invalidates: (args) => [ReadFile.entry(args)],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/**
 * An edit typed into the editor: the tab's read holds it at once, as apps/web's optimistic file
 * data, and the file's save session writes it once typing stops.
 */
export class RecordFileEdit extends Command.Service<RecordFileEdit>()("t3/files/RecordFileEdit", {
  args: {
    ...ReadFile.args.fields,
    previous: FilesApi.WorkspaceFileContents,
    contents: Schema.String,
  },
  mode: "queue",
  optimistic: ({ environmentId, cwd, relativePath, previous, contents }) => [
    ReadFile.patch({ environmentId, cwd, relativePath }, () => editedFile(previous, contents)),
  ],
  writes: (_, { environmentId, cwd, relativePath, previous, contents }) => [
    ReadFile.set({ environmentId, cwd, relativePath }, editedFile(previous, contents)),
  ],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const saves = yield* FileSaves;
      return ({ environmentId, cwd, relativePath, contents }) =>
        saves.change({ environmentId, cwd, relativePath }, contents);
    }),
  );
}

/** Write access came back: unsaved edits are written again, as apps/web's session recovers. */
class ResumeFileSave extends Command.Service<ResumeFileSave>()("t3/files/ResumeFileSave", {
  args: ReadFile.args,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const saves = yield* FileSaves;
      return (target) => saves.resume(target);
    }),
  );
}

const editedFile = (
  previous: FilesApi.WorkspaceFileContents,
  contents: string,
): FilesApi.WorkspaceFileContents => ({
  ...previous,
  contents,
  byteLength: new TextEncoder().encode(contents).length,
});

/** Counts case-insensitive matches line by line, as the renderer highlights them. */
export function countMatches(contents: string, query: string): number {
  const needle = query.toLowerCase();
  if (needle.length === 0) return 0;
  let count = 0;
  for (const line of contents.toLowerCase().split("\n")) {
    let from = line.indexOf(needle);
    while (from !== -1) {
      count += 1;
      from = line.indexOf(needle, from + needle.length);
    }
  }
  return count;
}

// apps/web's OpenInPicker remembers the editor last picked, for every workspace.
const storedEditor = storedJson("t3code:last-editor", EditorId);
const MARKDOWN_RENDER_MAX_BYTES = 64 * 1024 * 1024;

const renderedOf = (path: string) => renderedKindOf(path, isMarkdownPath(path));

/** An HTML file's rendered page, which loads from the file's URL rather than its text. */
const showsPage = (path: string, showSource: boolean) => !showSource && renderedOf(path) === "html";

// apps/web's FileExplorerPane sizes, and its width shared by every file tab.
const storedExplorerWidth = storedJson("t3code.fileExplorerWidth", Schema.Number);
const EXPLORER_DEFAULT_WIDTH = 256;
const EXPLORER_MIN_WIDTH = 160;
const EXPLORER_MAX_WIDTH = 560;
const FILE_CONTENT_MIN_WIDTH = 256;

const platformOf = () => (typeof navigator === "undefined" ? "" : navigator.platform);

/** The remembered editor while the server can open files with it, else the server's first. */
const preferredEditor = (editors: ReadonlyArray<EditorId>, remembered: EditorId): EditorId | null =>
  editors.includes(remembered) ? remembered : (editors[0] ?? null);

/** apps/web's editorLabelForPlatform. */
const editorLabel = (id: EditorId, m: M) => {
  if (id !== "file-manager") {
    return (
      EDITORS.find((editor) => editor.id === id)?.label ??
      m(msg({ context: "noun, a code editor app" })`Editor`)
    );
  }
  const platform = platformOf();
  if (isMacPlatform(platform)) return "Finder";
  if (isWindowsPlatform(platform)) {
    return m(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return m(msg({ context: "the Linux file manager app" })`Files`);
};

/** apps/web's fileManagerActionForPath for a file: shown in its folder once the read settles. */
const fileManagerReveals = (
  config: AsyncResult.AsyncResult<typeof LiveServerConfig.success.Type, never>,
) =>
  Option.match(AsyncResult.value(config), {
    onNone: () => false,
    onSome: (value) => value.shellRevealInFileManager === true,
  });

const openInEditor = (props: FilePreviewProps, editor: EditorId, reveal: boolean) =>
  OpenFileInEditor.make({
    cwd: props.cwd,
    relativePath: props.relativePath,
    editor,
    line: 0,
    reveal: reveal && editor === "file-manager",
  }).pipe(
    Command.match({
      onSuccess: () => FilePreviewMessage.SucceededOpenInEditor(),
      onFailure: (error) =>
        FilePreviewMessage.FailedOpenInEditor({ message: FilesApi.filesErrorText(error) }),
    }),
  );

const availableEditorsOf = (
  config: AsyncResult.AsyncResult<typeof LiveServerConfig.success.Type, never>,
): ReadonlyArray<EditorId> =>
  Option.match(AsyncResult.value(config), {
    onNone: () => [],
    onSome: (value) => value.availableEditors,
  });

interface PickerQueries {
  readonly file: AsyncResult.AsyncResult<FilesApi.WorkspaceFileContents, unknown>;
  readonly config: AsyncResult.AsyncResult<typeof LiveServerConfig.success.Type, never>;
  readonly remoteOpen: AsyncResult.AsyncResult<typeof LiveRemoteOpen.success.Type, never>;
  readonly remoteEditors: AsyncResult.AsyncResult<ReadonlyArray<EditorId>, never>;
}

/** apps/web's useRemoteOpenState: editors run on the server until the environment resolves. */
const remoteOpenOf = (queries: Pick<PickerQueries, "remoteOpen">) =>
  Option.getOrElse(AsyncResult.value(queries.remoteOpen), () => ({
    state: { mode: "local-exec" } satisfies RemoteOpenState,
    label: null,
  }));

/** Remote editors run on the viewing machine, so they are this machine's, not the server's. */
const pickerEditorsOf = (queries: PickerQueries): ReadonlyArray<EditorId> =>
  remoteOpenOf(queries).state.mode === "local-exec"
    ? availableEditorsOf(queries.config)
    : Option.getOrElse(AsyncResult.value(queries.remoteEditors), () => []);

/**
 * apps/web's file manager entry shows a file in its folder, which needs the read to settle and
 * the server to support revealing; until then it is unavailable.
 */
const fileManagerAvailable = (
  props: FilePreviewProps,
  queries: Pick<PickerQueries, "file" | "config">,
) =>
  (previewKindOf(props.relativePath) !== "text" || !AsyncResult.isInitial(queries.file)) &&
  fileManagerReveals(queries.config);

/** The OpenInPicker primary button's open, or null while it is disabled. */
const openPreferred = (props: FilePreviewProps, queries: PickerQueries, remembered: EditorId) => {
  const { state } = remoteOpenOf(queries);
  if (state.mode === "remote-unavailable") return null;
  const editor = preferredEditor(pickerEditorsOf(queries), remembered);
  if (editor === null) return null;
  if (state.mode === "remote-links") {
    const url = buildRemoteOpenUrl({
      editor,
      ...state.host,
      absolutePath: workspaceHostPath(props.cwd, props.relativePath),
      isFile: true,
    });
    return url === undefined
      ? null
      : OpenRemoteEditorUrl.make({ url }).pipe(
          Command.map((opened) => FilePreviewMessage.OpenedRemoteEditorUrl({ editor, opened })),
        );
  }
  if (editor === "file-manager" && !fileManagerAvailable(props, queries)) return null;
  return openInEditor(props, editor, true);
};

/**
 * apps/web shows a rendered file's source while a line reveal is pending, until the user picks
 * the rendered view again.
 */
const sourceShownOf = (
  props: Pick<FilePreviewProps, "revealLine">,
  model: Pick<FilePreviewModel, "showSource" | "revealHandled">,
) => model.showSource || (props.revealLine > 0 && model.revealHandled !== props.revealLine);

const fileArgs = (props: FilePreviewProps) => ({
  environmentId: props.environmentId,
  cwd: props.cwd,
  relativePath: props.relativePath,
});

/** Media previews read a signed URL; text reads the file through its query. */
const createMediaUrl = (props: FilePreviewProps) =>
  CreateFileUrl.make({
    threadId: props.threadId ?? null,
    cwd: props.cwd,
    relativePath: props.relativePath,
  });

/** The file's text, or the last read while a newer one loads. */
const fileOf = (result: AsyncResult.AsyncResult<FilesApi.WorkspaceFileContents, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

/** The thread composer's draft key, which holds review comments; "" without a thread. */
const reviewKeyOf = (props: FilePreviewProps) =>
  props.threadId === undefined || props.threadId.length === 0
    ? ""
    : threadReviewCommentsKey(props.environmentId, props.threadId);

/** A comment id the draft does not hold yet, from its file and lines. */
const fileCommentId = (
  path: string,
  lines: { readonly start: number; readonly end: number },
  taken: ReadonlyArray<{ readonly id: string }>,
) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < path.length; index += 1) {
    hash = Math.imul(hash ^ path.charCodeAt(index), 0x01000193) >>> 0;
  }
  const base = `file-comment-${hash.toString(16)}-${lines.start}-${lines.end}`;
  let n = 0;
  while (taken.some((comment) => comment.id === `${base}-${n}`)) n += 1;
  return `${base}-${n}`;
};

const wrapOf = (model: Pick<FilePreviewModel, "wordWrap" | "wrapOverride">) =>
  model.wrapOverride ?? model.wordWrap;

export const FilePreviewNoDeps = Html.component({
  name: "FilePreview",
  props: FilePreviewProps,
  model: FilePreviewModel,
  message: FilePreviewMessage,
  events: FilePreviewEvents,
  reads: {
    i18n: I18n,
    // The thread composer's draft comments; this file's are listed above it.
    reviewComments: { owner: DraftReviewComments, select: (_model, props) => reviewKeyOf(props) },
  },
  queries: {
    file: {
      query: ReadFile,
      args: ({ props }) =>
        previewKindOf(props.relativePath) === "text" ? fileArgs(props) : undefined,
      dropPrevious: true,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? FilePreviewMessage.ReadFileContents() : undefined,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    remoteOpen: {
      query: LiveRemoteOpen,
      args: ({ props, queries }) => ({
        environmentId: props.environmentId,
        remoteOpenTargets: Option.match(AsyncResult.value(queries.config), {
          onNone: () => [],
          onSome: (config) => config.remoteOpenTargets ?? [],
        }),
      }),
    },
    remoteEditors: { query: GetRemoteCapableEditors, args: () => ({}) },
    writeAccess: {
      query: GetFileWriteAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? FilePreviewMessage.ChangedWriteAccess({ writable: result.value })
          : undefined,
    },
  },
  restore: false,
}).make({
  init: ($) => {
    const showSource = !prefersRendered(renderedOf($.props.relativePath));
    const sourceShown = sourceShownOf($.props, { showSource, revealHandled: 0 });
    const step = $.set({
      mediaUrl: null,
      urlError: null,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      showSource,
      findOpen: false,
      findQuery: "",
      activeMatch: 0,
      copied: false,
      notice: null,
      commentDraft: null,
      base: null,
      edited: null,
      save: { pending: false, error: null },
      revealHandled: 0,
      announcement: "",
      editor: storedEditor.readOr($.props.editor),
      editorMenuOpen: false,
      remoteHintSeen: storedRemoteOpenHintSeen.readOr(false),
      tooltip: null,
      explorerWidth: storedExplorerWidth.readOr(EXPLORER_DEFAULT_WIDTH),
    });
    return previewKindOf($.props.relativePath) !== "text" ||
      showsPage($.props.relativePath, sourceShown)
      ? step.run(createMediaUrl($.props))
      : step;
  },
  update: {
    // A text file past the read limit shows in full from a download URL. A read that differs
    // from the editor's text is a change on disk: it replaces the editor's document unless edits
    // are still unsaved, as apps/web's editor keeps its own draft until it is written.
    ReadFileContents: ($) => {
      const file = fileOf($.queries.file);
      const current = $.model.edited ?? $.model.base;
      const replace =
        file !== null && file.contents !== current && (current === null || !$.model.save.pending);
      const step = replace ? $.evolve({ base: file.contents, edited: null }) : $;
      return isLargeText($.props.relativePath, file) && $.model.mediaUrl === null
        ? step.run(
            CreateFileUrl.make({
              threadId: $.props.threadId ?? null,
              cwd: $.props.cwd,
              relativePath: $.props.relativePath,
              download: true,
            }),
          )
        : step;
    },
    SucceededCreateFileUrl: ($, { url }) => $.evolve({ mediaUrl: url, urlError: null }),
    FailedCreateFileUrl: ($, { message }) => $.evolve({ urlError: message }),
    PressedRetry: ($) =>
      previewKindOf($.props.relativePath) === "text"
        ? $.evolve({ mediaUrl: null, urlError: null }).run(
            RereadFile.make(fileArgs($.props)),
            ...(showsPage($.props.relativePath, sourceShownOf($.props, $.model))
              ? [createMediaUrl($.props)]
              : []),
          )
        : $.evolve({ mediaUrl: null, urlError: null }).run(createMediaUrl($.props)),
    ToggledWrap: ($) => $.evolve({ wrapOverride: !wrapOf($.model) }),
    ChangedWordWrap: ($, { wordWrap }) => $.evolve({ wordWrap }),
    ToggledSource: ($) => {
      const showSource = !sourceShownOf($.props, $.model);
      const save = saveRendered(renderedOf($.props.relativePath), !showSource);
      const page =
        showsPage($.props.relativePath, showSource) && $.model.mediaUrl === null
          ? createMediaUrl($.props)
          : null;
      return $.evolve({ showSource, revealHandled: $.props.revealLine }).run(
        ...(save === null ? [] : [save]),
        ...(page === null ? [] : [page]),
      );
    },
    PressedFindShortcut: ($) =>
      $.evolve({ findOpen: true, showSource: true }).run(
        HtmlCommand.focus(FindInput, () => FilePreviewMessage.FocusedFindInput()),
      ),
    FocusedFindInput: ($) => $.model,
    PressedCloseFind: ($) => $.evolve({ findOpen: false, findQuery: "", activeMatch: 0 }),
    UpdatedFindQuery: ($, { value }) => $.evolve({ findQuery: value, activeMatch: 0 }),
    PressedFindKey: ($, { key, shift }) => {
      if (key === "Escape") return $.evolve({ findOpen: false, findQuery: "", activeMatch: 0 });
      if (key !== "Enter") return $;
      const total = countMatches(fileOf($.queries.file)?.contents ?? "", $.model.findQuery);
      if (total === 0) return $;
      return $.evolve({
        activeMatch: (index) => (shift ? (index - 1 + total) % total : (index + 1) % total),
      });
    },
    PressedNextMatch: ($) => {
      const total = countMatches(fileOf($.queries.file)?.contents ?? "", $.model.findQuery);
      return total === 0 ? $ : $.evolve({ activeMatch: (index) => (index + 1) % total });
    },
    PressedPreviousMatch: ($) => {
      const total = countMatches(fileOf($.queries.file)?.contents ?? "", $.model.findQuery);
      return total === 0 ? $ : $.evolve({ activeMatch: (index) => (index - 1 + total) % total });
    },
    PressedCopyContents: ($) =>
      fileOf($.queries.file) === null
        ? $
        : $.evolve({ copied: true }).run(
            CopyText.make({ text: fileOf($.queries.file)?.contents ?? "" }),
          ),
    PressedOpenInEditor: ($) => {
      const open = openPreferred($.props, $.queries, $.model.editor);
      return open === null ? $ : $.evolve({ notice: null }).run(open);
    },
    PressedOpenFavoriteShortcut: ($) => {
      const open = openPreferred($.props, $.queries, $.model.editor);
      return open === null ? $ : $.evolve({ notice: null }).run(open);
    },
    OpenedEditorMenu: ($) => $.evolve({ editorMenuOpen: true }),
    DismissedEditorMenu: ($) => $.evolve({ editorMenuOpen: false }),
    // apps/web's toolbar picker: choosing an editor makes it the preferred one; the button opens.
    PickedEditor: ($, { value }) => {
      const editor = pickerEditorsOf($.queries).find((id) => id === value);
      return editor === undefined
        ? $.evolve({ editorMenuOpen: false })
        : $.evolve({ editor, editorMenuOpen: false }).run(storedEditor.save(editor));
    },
    RequestedOpenFileFromExplorer: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedOpenFile({ path })),
    // apps/web's "Open preview": Markdown opens rendered from now on, then the file opens.
    RequestedOpenPreviewFromExplorer: ($, { path }) => {
      const save = saveRendered("markdown", true);
      return $.run(...(save === null ? [] : [save])).emit(
        FilePreviewEvents.RequestedOpenFile({ path }),
      );
    },
    RequestedOpenFileFromBreadcrumbs: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedOpenFile({ path })),
    RequestedNavigateFolderFromBreadcrumbs: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedRevealFolder({ path })),
    RequestedMentionFromExplorer: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedMention({ path })),
    ResizedExplorer: ($, { width }) =>
      $.evolve({ explorerWidth: width }).run(storedExplorerWidth.save(width)),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    SucceededOpenInEditor: ($) => {
      const editor = preferredEditor(availableEditorsOf($.queries.config), $.model.editor);
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        notice: null,
        announcement:
          editor === null ? "" : m(msg`Opened in ${{ editor: editorLabel(editor, m) }}`),
      });
    },
    // Only an accepted link counts: an older desktop build can refuse the editor's scheme.
    OpenedRemoteEditorUrl: ($, { editor, opened }) => {
      if (!opened) return $;
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        editor,
        remoteHintSeen: true,
        notice: null,
        announcement: m(msg`Opened in ${{ editor: editorLabel(editor, m) }}`),
      }).run(storedRemoteOpenHintSeen.save(true), storedEditor.save(editor));
    },
    FailedOpenInEditor: ($, { message }) =>
      $.evolve({
        notice: {
          text: `${messagesFor($.reads.i18n.locale)(msg("Could not open file"))}. ${message}`,
          tone: "error",
        },
      }),
    PressedToggleExplorer: ($) => $.emit(FilePreviewEvents.RequestedToggleExplorer()),
    PressedCommentGutter: ($, { start, end }) =>
      $.evolve({ commentDraft: { start, end, text: "" } }),
    UpdatedComment: ($, { text }) =>
      $.evolve({ commentDraft: (draft) => (draft === null ? null : { ...draft, text }) }),
    PressedCancelComment: ($) => $.evolve({ commentDraft: null }),
    SubmittedComment: ($) => {
      const draft = $.model.commentDraft;
      const contents = $.model.edited ?? fileOf($.queries.file)?.contents;
      if (draft === null || draft.text.trim().length === 0 || contents === undefined) return $;
      const comment = buildFileReviewComment({
        id: fileCommentId($.props.relativePath, draft, $.reads.reviewComments),
        filePath: $.props.relativePath,
        startLine: draft.start,
        endLine: draft.end,
        text: draft.text,
        contents,
      });
      return $.evolve({ commentDraft: null }).run(
        AddReviewComment.make({ key: reviewKeyOf($.props), comment }),
      );
    },
    PressedRemoveComment: ($, { id }) =>
      $.run(RemoveReviewComment.make({ key: reviewKeyOf($.props), id })),
    EditedFile: ($, { contents }) => {
      const previous = fileOf($.queries.file);
      if (previous === null) return $;
      const step = $.evolve({ edited: contents, save: (save) => ({ ...save, pending: true }) });
      const recorded = step.run(RecordFileEdit.make({ ...fileArgs($.props), previous, contents }));
      return $.model.save.pending
        ? recorded
        : recorded.emit(FilePreviewEvents.ChangedPendingSave({ pending: true }));
    },
    // apps/web's RenderedMarkdownSurface: a toggled task rewrites its marker in the latest text
    // and saves like a typed edit.
    ToggledMarkdownTask: ($, { markerOffset, checked }) => {
      const previous = fileOf($.queries.file);
      if (previous === null) return $;
      const contents = setMarkdownTaskChecked(previous.contents, markerOffset, checked);
      if (contents === previous.contents) return $;
      const recorded = $.evolve({
        edited: contents,
        save: (save) => ({ ...save, pending: true }),
      }).run(RecordFileEdit.make({ ...fileArgs($.props), previous, contents }));
      return $.model.save.pending
        ? recorded
        : recorded.emit(FilePreviewEvents.ChangedPendingSave({ pending: true }));
    },
    // Sent on every change of the session, so a reopened tab clears a dot its last tab left.
    ChangedSaveStatus: ($, { status }) =>
      $.evolve({ save: status }).emit(
        FilePreviewEvents.ChangedPendingSave({ pending: status.pending }),
      ),
    ChangedWriteAccess: ($, { writable }) =>
      writable && $.model.save.pending ? $.run(ResumeFileSave.make(fileArgs($.props))) : $,
  },
  subscriptions: ({ props, model, queries }) => [
    // apps/web's save session lease: the file's save state while the tab is open, and a flush of
    // its unsaved edits when the tab goes away.
    previewKindOf(props.relativePath) === "text" &&
      Subscription.make("saveStatus", [props.environmentId, props.cwd, props.relativePath], () =>
        Stream.unwrap(
          Effect.map(FileSaves, (saves) => {
            const target = fileArgs(props);
            return saves.status(target).pipe(
              Stream.map((status) => FilePreviewMessage.ChangedSaveStatus({ status })),
              Stream.ensuring(saves.flush(target)),
            );
          }),
        ),
      ),
    // apps/web's OpenInPickerShortcut: the shown file's picker answers editor.openFavorite ahead
    // of the thread's, so it listens in the capture phase.
    props.active !== false &&
      HtmlSubscription.onDocument(
        "keydown",
        (press) => {
          if (press.defaultPrevented || press.repeat || press.composing) return undefined;
          const command = resolveShortcutCommand(press, {
            keybindings: keybindingsOf(queries.config),
          });
          return command === "editor.openFavorite" &&
            openPreferred(props, queries, model.editor) !== null
            ? FilePreviewMessage.PressedOpenFavoriteShortcut()
            : undefined;
        },
        { capture: true, preventDefault: true },
      ),
    Subscription.make(
      "wordWrap",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
          api.clientSettings.pipe(
            Stream.map((settings) => settings.wordWrap),
            Stream.changes,
            Stream.map((wordWrap) => FilePreviewMessage.ChangedWordWrap({ wordWrap })),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const wrap = wrapOf(model);
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const file = fileOf(h.queries.file);
    // A failed reread keeps the last read showing; only a file never read shows the error.
    const read = h.queries.file;
    const readError =
      file === null && AsyncResult.isFailure(read)
        ? Option.match(AsyncResult.error(read), {
            onSome: (failure) => fileReadErrorView(failure, m),
            onNone: () => ({
              message: m(msg("Could not read file")),
              attemptedPath: null,
              cwd: null,
            }),
          })
        : null;
    const error = model.urlError;
    // apps/web's AuthFilesystemWriteScope: editing waits for the answer, and an unanswered
    // check leaves the file editable for the server to refuse.
    const writable = Option.getOrElse(AsyncResult.value(h.queries.writeAccess), () => true);
    const readOnly = AsyncResult.isSuccess(h.queries.writeAccess) && !h.queries.writeAccess.value;
    const sourceShown = sourceShownOf(props, model);
    const kind = previewKindOf(props.relativePath);
    const markdown = isMarkdownPath(props.relativePath);
    const rendered = renderedKindOf(props.relativePath, markdown);
    const total = file ? countMatches(file.contents, model.findQuery) : 0;
    const textReady = file !== null && !file.binary;
    const documentPreview = documentKindOf(props.relativePath) !== null || isBinaryKind(kind);
    const rendersOwnSave =
      documentPreview ||
      (kind === "text" && file?.binary === true) ||
      (kind === "pdf" && !isElectron);
    const largeText = isLargeText(props.relativePath, file);
    const tips: Tips<FilePreviewMessage> = {
      openId: model.tooltip,
      onOpen: (id) => FilePreviewMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => FilePreviewMessage.RequestedCloseTooltip({ id }),
    };
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    // apps/web's OpenInPicker, compact: the preferred editor's button joined to a menu of editors.
    const platform = platformOf();
    const available = new Set(pickerEditorsOf(h.queries));
    const options = editorIconOptions(platform).filter((option) => available.has(option.value));
    const editors = options.map((option) => option.value);
    const remote = remoteOpenOf(h.queries);
    const environment = remote.label;
    const unavailableReason =
      remote.state.mode === "remote-unavailable"
        ? environment !== null
          ? m(msg`No SSH route to ${{ environment }}`)
          : m(msg("No SSH route to this machine"))
        : remote.state.mode === "remote-links" && editors.length === 0
          ? environment !== null
            ? m(msg`Open from a computer to edit on ${{ environment }}`)
            : m(msg("Open from a computer to edit on this machine"))
          : null;
    const remoteHint =
      remote.state.mode === "remote-links" && !model.remoteHintSeen
        ? environment !== null
          ? m(msg`Opens over SSH. Needs your key on ${{ environment }}`)
          : m(msg("Opens over SSH. Needs your key on this machine"))
        : null;
    const notices = [
      ...(unavailableReason !== null
        ? [unavailableReason]
        : editors.length === 0
          ? [m(msg("No installed editors found"))]
          : []),
      ...(unavailableReason === null && remoteHint !== null ? [remoteHint] : []),
    ];
    const pickable = unavailableReason === null ? editors : [];
    const editor = preferredEditor(editors, model.editor);
    const shortcut = shortcutLabelForCommand("editor.openFavorite", {
      keybindings: keybindingsOf(h.queries.config),
    });
    const openFileLabel = m(msg("Open file in preferred editor"));
    const editorPicker = Menu.Root(h, {
      key: "editor",
      props: {
        open: model.editorMenuOpen,
        items: [
          ...pickable.map((id) => ({ value: id, label: editorLabel(id, m) })),
          ...notices.map((label, index) => ({ value: `notice:${index}`, label, disabled: true })),
        ],
        side: "bottom",
        align: "end",
      },
      onEmit: Menu.events(h, {
        onOpen: () => FilePreviewMessage.OpenedEditorMenu(),
        onClose: () => FilePreviewMessage.DismissedEditorMenu(),
        onPick: (value) => FilePreviewMessage.PickedEditor({ value }),
      }),
      view: (menu) => {
        // Built here, not in the tooltip's callback: a tooltip redraw would count a second trigger.
        const chooser = menu.trigger({ element: h.button });
        return h.div
          .attr("role", "group")
          .attr("aria-label", m(msg("Open in editor")))
          .class("flex w-fit shrink-0")
          .children(
            WithTooltip(h, tips, {
              id: "editor",
              label: openFileLabel,
              trigger: (tooltip) =>
                Button(h, {
                  variant: "outline",
                  size: "xs",
                  onPress: FilePreviewMessage.PressedOpenInEditor(),
                  disabled: openPreferred(props, h.queries, model.editor) === null,
                  element: tooltip.trigger(h.button),
                })
                  .attr("aria-label", openFileLabel)
                  .class("rounded-e-none border-e-0 before:rounded-e-none")
                  .children(
                    editor === null ? null : EditorIcon(h, editor, "size-3.5"),
                    h.span.class("sr-only").children(
                      m(
                        msg({
                          context: "verb, opens the project in the preferred editor",
                        })`Open`,
                      ),
                    ),
                  ),
            }),
            h.div.attr("aria-hidden", "true").class("w-px self-stretch bg-input"),
            WithTooltip(h, tips, {
              id: "choose-editor",
              label: m(msg("Choose editor")),
              trigger: (tooltip) =>
                Button(h, {
                  variant: "outline",
                  size: "icon-xs",
                  element: tooltip.trigger(chooser),
                })
                  .attr("aria-label", m(msg("Choose editor")))
                  .class("rounded-s-none border-s-0 before:rounded-s-none")
                  .children(LucideIcon(h, ChevronDown, { size: 16 }).attr("class", "size-4")),
            }),
            Menu.Popup(h, menu).children(
              ...pickable.map((id) =>
                Menu.Item(h, menu, { value: id })
                  .key(id)
                  .children(
                    EditorIcon(h, id, MENU_EDITOR_ICON),
                    h.span.class("min-w-0 flex-1 truncate").children(editorLabel(id, m)),
                    id === editor && shortcut !== null && Menu.Shortcut(h).children(shortcut),
                  ),
              ),
              ...notices.map((label, index) =>
                Menu.Item(h, menu, { value: `notice:${index}` })
                  .key(`notice:${index}`)
                  .children(label),
              ),
            ),
          );
      },
    });

    const renderedToggleLabel =
      rendered === null ? "" : renderedToggleLabelOf(m, rendered, !sourceShown);
    // apps/web's file subheader, inline in the right panel: path, then the file's actions.
    const header = h.div
      .attr("data-surface-subheader", "")
      .class(SUBHEADER_CLASS)
      .children(
        h.div
          .attr("data-file-breadcrumbs", "")
          .class(
            "flex h-full min-w-0 flex-1 items-center overflow-x-auto text-xs [scrollbar-width:none]",
          )
          .children(
            h.div.class("flex h-full w-max min-w-full items-center").children(
              FileBreadcrumbs(h, {
                key: "breadcrumbs",
                props: {
                  environmentId: props.environmentId,
                  cwd: props.cwd,
                  projectName: props.projectName,
                  relativePath: props.relativePath,
                  canNavigateFolder: true,
                },
                onEmit: (event) =>
                  event._tag === "RequestedOpenFile"
                    ? FilePreviewMessage.RequestedOpenFileFromBreadcrumbs({ path: event.path })
                    : FilePreviewMessage.RequestedNavigateFolderFromBreadcrumbs({
                        path: event.path,
                      }),
              }),
            ),
          ),
        editorPicker,
        // apps/web renders Markdown up to 64 MB; a notebook has no source view.
        rendered !== null &&
          rendered !== "notebook" &&
          textReady &&
          !(rendered === "markdown" && file.byteLength > MARKDOWN_RENDER_MAX_BYTES)
          ? IconToggle(h, tips, {
              id: "rendered",
              label: renderedToggleLabel,
              pressed: !sourceShown,
              onToggle: FilePreviewMessage.ToggledSource(),
              children: !sourceShown
                ? icon(Code2)
                : rendered === "table"
                  ? icon(Table2)
                  : icon(Eye),
            })
          : null,
        kind === "text" && (rendered === null || sourceShown)
          ? IconToggle(h, tips, {
              id: "wrap",
              label: wrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
              pressed: wrap,
              onToggle: FilePreviewMessage.ToggledWrap(),
              children: icon(TextWrap),
            })
          : null,
        textReady && !file.truncated
          ? IconButton(h, tips, {
              id: "copy",
              label: model.copied ? m(msg("Copied")) : m(msg("Copy contents")),
              onPress: FilePreviewMessage.PressedCopyContents(),
              children: model.copied ? Icons.check(h, 13) : icon(Copy),
            })
          : null,
        // apps/web's Save file, and a large file's Copy that reads it whole. Documents and
        // binaries save from their own bar, and the browser's PDF viewer has its own.
        rendersOwnSave
          ? null
          : FileSaveActions(h, {
              key: "save",
              props: {
                threadId: props.threadId ?? null,
                cwd: props.cwd,
                relativePath: props.relativePath,
                copyUrl: largeText ? model.mediaUrl : null,
              },
            }),
        IconToggle(h, tips, {
          id: "explorer",
          label: props.explorerOpen ? m(msg("Hide file explorer")) : m(msg("Show file explorer")),
          pressed: props.explorerOpen,
          onToggle: FilePreviewMessage.PressedToggleExplorer(),
          children: icon(FolderTree),
        }),
      );
    const findBar = model.findOpen
      ? h.div
          .class(
            "flex h-9 shrink-0 items-center gap-1.5 border-b border-border bg-surface-raised px-2 text-muted-foreground",
          )
          .children(
            Icons.search(h, 12),
            h.input
              .ref(FindInput)
              .attr("type", "search")
              .attr("aria-label", m(msg("Find text")))
              .attr(
                "placeholder",
                m(msg({ context: "placeholder of the find-in-file field" })`Find`),
              )
              .class(
                "min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder",
              )
              .value(model.findQuery)
              .on("input", ({ value }) => FilePreviewMessage.UpdatedFindQuery({ value }))
              .on(
                "keydown",
                ({ key, shift }) =>
                  key === "Enter" || key === "Escape"
                    ? FilePreviewMessage.PressedFindKey({ key, shift })
                    : undefined,
                { preventDefault: true },
              ),
            h.span
              .attr("aria-live", "polite")
              .class("shrink-0 font-mono text-[10px] tabular-nums")
              .children(
                model.findQuery.length === 0
                  ? ""
                  : total === 0
                    ? m(msg("No results found."))
                    : `${model.activeMatch + 1}/${total}`,
              ),
            IconButton(h, tips, {
              id: "find-previous",
              label: m(msg("Previous match")),
              onPress: FilePreviewMessage.PressedPreviousMatch(),
              size: "icon-micro",
              variant: "ghost-muted",
              children: h.span.class("rotate-180").children(Icons.chevronDown(h, 12)),
            }),
            IconButton(h, tips, {
              id: "find-next",
              label: m(msg("Next match")),
              onPress: FilePreviewMessage.PressedNextMatch(),
              size: "icon-micro",
              variant: "ghost-muted",
              children: Icons.chevronDown(h, 12),
            }),
            IconButton(h, tips, {
              id: "find-close",
              label: m(msg("Close find")),
              onPress: FilePreviewMessage.PressedCloseFind(),
              size: "icon-micro",
              variant: "ghost-muted",
              children: Icons.x(h, 12),
            }),
          )
      : null;

    const draft = model.commentDraft;
    const commentForm = draft
      ? h.form
          .class("flex shrink-0 flex-col gap-2 border-b border-border bg-surface-raised p-2")
          .on("submit", () => FilePreviewMessage.SubmittedComment())
          .children(
            h.span.class("font-mono text-[10px] text-muted-foreground").children(
              m(
                msg`Comment on lines ${{
                  rangeLabel:
                    draft.start === draft.end
                      ? `L${draft.start}`
                      : m(
                          msg`L${{ start: String(draft.start) }} to L${{ end: String(draft.end) }}`,
                        ),
                }}`,
              ),
            ),
            Textarea(h, { size: "sm" })
              .attr("aria-label", m(msg("Review comment")))
              .attr("placeholder", m(msg("Add a comment…")))
              .attr("rows", "3")
              .value(draft.text)
              .on("input", ({ value }) => FilePreviewMessage.UpdatedComment({ text: value }))
              .on(
                "keydown",
                ({ key, meta, ctrl }) =>
                  key === "Enter" && (meta || ctrl)
                    ? FilePreviewMessage.SubmittedComment()
                    : key === "Escape"
                      ? FilePreviewMessage.PressedCancelComment()
                      : undefined,
                { preventDefault: true },
              ),
            h.div.class("flex justify-end gap-1.5").children(
              Button(h, {
                variant: "ghost",
                size: "xs",
                onPress: FilePreviewMessage.PressedCancelComment(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                size: "xs",
                onPress: FilePreviewMessage.SubmittedComment(),
                disabled: draft.text.trim().length === 0,
              }).children(m(msg({ context: "verb, submit button" })`Comment`)),
            ),
          )
      : null;

    // apps/web draws these under their lines; this file view lists them above the file.
    const fileComments = h.reads.reviewComments.filter(
      (comment) => comment.sectionId === `file:${props.relativePath}`,
    );
    const savedComments =
      fileComments.length === 0
        ? null
        : h.ul
            .class(
              "flex shrink-0 flex-col divide-y divide-border/30 border-b border-border/60 max-h-48 overflow-y-auto",
            )
            .children(
              fileComments.map((comment) =>
                h.li
                  .key(comment.id)
                  .attr("data-diff-comment-annotation", "")
                  .class(
                    "group/comment flex min-w-0 items-start gap-2.5 border-s-2 border-primary/55 bg-primary/[0.045] px-3 py-2.5 font-sans text-foreground",
                  )
                  .children(
                    LucideIcon(h, MessageCircle, { size: 14 }).attr(
                      "class",
                      "size-3.5 h-5 shrink-0 text-primary/70",
                    ),
                    h.span
                      .class("h-5 shrink-0 font-mono text-2xs leading-5 text-muted-foreground")
                      .children(reviewCommentRangeText(comment.rangeLabel, m)),
                    h.p
                      .attr("dir", "auto")
                      .class("min-w-0 flex-1 whitespace-pre-wrap text-sm leading-5")
                      .children(comment.text),
                    h.span
                      .class(
                        "-my-1 -mr-1 flex shrink-0 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100 max-sm:opacity-100",
                      )
                      .children(
                        Button(h, {
                          variant: "ghost-muted",
                          size: "icon-xs",
                          onPress: FilePreviewMessage.PressedRemoveComment({ id: comment.id }),
                        })
                          .attr("aria-label", m(msg("Delete comment")))
                          .children(LucideIcon(h, Trash2, { size: 12 }).attr("class", "size-3")),
                      ),
                  ),
              ),
            );

    const mediaOf = (url: string) => {
      const viewer = { url, name: props.relativePath, theme: props.theme };
      const fallback = () => SurfaceLoading(h, m);
      switch (kind) {
        case "text":
          return null;
        case "archive":
        case "sqlite":
          return BinaryPreview(h, {
            fallback,
            key: `binary:${url}`,
            props: { ...viewer, kind },
          });
        case "docx":
        case "xlsx":
        case "pptx":
          return OpenXmlPreview(h, {
            fallback,
            key: `openxml:${url}`,
            props: { ...viewer, kind },
          });
        case "odt":
        case "ods":
        case "odp":
        case "rtf":
        case "epub":
          return OfficePreview(h, {
            fallback,
            key: `office:${url}`,
            props: { ...viewer, kind },
          });
        case "image":
          return PreviewImage(h, {
            key: `image:${url}`,
            props: {
              src: url,
              name: props.relativePath,
              path: workspaceHostPath(props.cwd, props.relativePath),
              workspaceRoot: props.cwd,
            },
          });
        case "font":
          return FontPreview(h, { key: `font:${url}`, props: { url } });
        case "video":
        case "audio":
          return MediaFilePreview(h, {
            key: `media:${url}`,
            props: { url, name: props.relativePath, kind },
          });
        case "pdf":
          return PdfPage(h, props.relativePath, url);
      }
    };
    // apps/web's WorkspaceDocumentPreview: the file's own "File › name" bar, with its Save.
    const workspaceFileBar = (
      body: ReturnType<typeof mediaOf> | ReturnType<typeof UnsupportedFile<FilePreviewMessage>>,
    ) =>
      h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden bg-background").children(
        h.div
          .attr("data-surface-subheader", "")
          .class(SUBHEADER_CLASS)
          .children(
            h.div.class("flex min-w-0 flex-1 items-center text-xs").children(
              h.span
                .class("shrink-0 px-0.5 text-muted-foreground")
                .children(m(msg({ context: "label for a file opened from the workspace" })`File`)),
              LucideIcon(h, ChevronRight, { size: 14 }).attr(
                "class",
                "mx-1 size-3.5 shrink-0 text-muted-foreground/60",
              ),
              h.span
                .attr("aria-current", "page")
                .class("min-w-0 truncate px-0.5 font-medium text-foreground")
                .children(props.relativePath.split(/[\\/]/).at(-1) || props.relativePath),
            ),
            FileSaveActions(h, {
              key: "document-save",
              props: {
                threadId: props.threadId ?? null,
                cwd: props.cwd,
                relativePath: props.relativePath,
                copyUrl: null,
              },
            }),
          ),
        body,
      );
    const largeMarkdown =
      rendered === "markdown" &&
      !sourceShown &&
      file !== null &&
      file.byteLength <= MARKDOWN_RENDER_MAX_BYTES;
    // A truncated text file is never editable, so its full view replaces the source view.
    const media =
      model.mediaUrl === null
        ? null
        : largeText && file !== null
          ? LargeTextPreview(h, {
              fallback: () => SurfaceLoading(h, m),
              key: `large:${model.mediaUrl}:${rendered === "table" && !sourceShown}:${largeMarkdown}`,
              props: {
                url: model.mediaUrl,
                name: props.relativePath,
                preview: file.contents,
                sizeBytes: file.byteLength,
                theme: props.theme,
                wrap,
                delimiter:
                  rendered === "table" && !sourceShown
                    ? filePreviewDelimiter({ name: props.relativePath })
                    : null,
                markdownCwd: largeMarkdown ? props.cwd : null,
                ...(props.threadId ? { threadId: props.threadId } : {}),
              },
            })
          : documentPreview
            ? workspaceFileBar(mediaOf(model.mediaUrl))
            : mediaOf(model.mediaUrl);

    // Rendered views that replace a large file's text view: the page loads from its URL, and a
    // diagram draws from the first megabyte, as apps/web's.
    const page =
      rendered === "html" && !sourceShown
        ? model.mediaUrl === null
          ? SurfaceLoading(h, m)
          : HtmlPage(h, props.relativePath, model.mediaUrl)
        : rendered === "mermaid" && !sourceShown && textReady
          ? MermaidFilePreview(h, { key: "mermaid", props: { text: file.contents } })
          : null;
    // The editor shows where no rendered view replaces the file's text.
    const sourceShownOrPlain = rendered === null || (rendered !== "notebook" && sourceShown);
    // apps/web's read failure: the reason, the path the server tried, and the workspace folder.
    const readErrorView = (view: {
      message: string;
      attemptedPath: string | null;
      cwd: string | null;
    }) =>
      h.div
        .attr("role", "alert")
        .class("scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto")
        .children(
          h.div
            .class(
              "my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed",
            )
            .children(
              h.p.class("text-destructive").children(view.message),
              view.attemptedPath === null
                ? null
                : h.p
                    .class("text-muted-foreground")
                    .children(
                      m(msg("Attempted path")),
                      h.code
                        .class("block break-all font-mono text-foreground select-all")
                        .children(view.attemptedPath),
                    ),
              h.p
                .class("text-muted-foreground")
                .children(
                  m(
                    msg`Workspace folder: ${{ folder: view.cwd ?? props.cwd }}. Check the link's path or locate the file in Files.`,
                  ),
                ),
            ),
        );
    const body =
      model.urlError !== null && kind === "image"
        ? SurfaceFailure(h, m, m(msg("Unable to load workspace image.")))
        : model.urlError !== null && kind === "audio"
          ? SurfaceFailure(h, m, m(msg("Unable to load audio.")), FilePreviewMessage.PressedRetry())
          : error !== null
            ? SurfaceFailure(h, m, error, FilePreviewMessage.PressedRetry())
            : readError !== null
              ? readErrorView(readError)
              : page !== null
                ? page
                : media !== null
                  ? media
                  : file === null
                    ? h.div
                        .attr("role", "status")
                        .attr("aria-label", m(msg("Loading file")))
                        .class(
                          "flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground",
                        )
                        .children(Spinner(h))
                    : file.binary
                      ? workspaceFileBar(UnsupportedFile(h, m, props.relativePath))
                      : rendered === "table" && !sourceShown
                        ? LargeTextPreview(h, {
                            fallback: () => SurfaceLoading(h, m),
                            key: `table:${props.relativePath}:${contentKey(file)}`,
                            props: {
                              url: "",
                              text: file.contents,
                              name: props.relativePath,
                              preview: "",
                              sizeBytes: file.byteLength,
                              theme: props.theme,
                              wrap,
                              delimiter: filePreviewDelimiter({ name: props.relativePath }),
                              markdownCwd: null,
                            },
                          })
                        : // A notebook has no source view, as apps/web's notebook document.
                          rendered === "notebook"
                          ? NotebookPreview(h, {
                              key: `notebook:${props.relativePath}:${contentKey(file)}`,
                              props: {
                                text: file.contents,
                                sizeBytes: file.byteLength,
                                theme: props.theme,
                              },
                            })
                          : markdown && !sourceShown
                            ? h.div.class("min-h-0 flex-1 overflow-y-auto").children(
                                // Workspace-relative links and images resolve against the checkout.
                                ChatMarkdown(h, {
                                  key: "markdown",
                                  props: {
                                    markdown: file.contents,
                                    theme: props.theme,
                                    className:
                                      "t3-words-markdown t3-chat-markdown mx-auto max-w-4xl px-6 py-5",
                                    findText: false,
                                    // apps/web: a writable file's task checkboxes toggle and save.
                                    editableTasks: writable && !readOnly,
                                    ...(props.cwd ? { cwd: props.cwd } : {}),
                                    ...(props.threadId ? { threadId: props.threadId } : {}),
                                  },
                                  onEmit: (event) =>
                                    event._tag === "ToggledTask"
                                      ? FilePreviewMessage.ToggledMarkdownTask({
                                          markerOffset: event.markerOffset,
                                          checked: event.checked,
                                        })
                                      : undefined,
                                }),
                              )
                            : h.div
                                .key(`src:${props.relativePath}`)
                                .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background")
                                .children(
                                  h.pre.class("sr-only").children(file.contents.slice(0, 20000)),
                                  h.div.onMount(
                                    RenderEditableFile({
                                      fileName: props.relativePath,
                                      contents: model.base ?? file.contents,
                                      theme: props.theme,
                                      wrap: wrap,
                                      query: model.findOpen ? model.findQuery : "",
                                      activeMatch: model.activeMatch,
                                      revealLine: props.revealLine,
                                      commentable: props.commentable,
                                      commentOpen: model.commentDraft !== null,
                                      editable: writable && !file.truncated,
                                    }).pipe(
                                      Mount.map((output) =>
                                        output._tag === "Edited"
                                          ? FilePreviewMessage.EditedFile({
                                              contents: output.contents,
                                            })
                                          : FilePreviewMessage.PressedCommentGutter({
                                              start: output.start,
                                              end: output.end,
                                            }),
                                      ),
                                    ),
                                  ),
                                );

    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
      .on(
        "keydown",
        ({ key, meta, ctrl, alt, shift }) => {
          if (!(meta || ctrl) || alt || shift) return undefined;
          const lower = key.toLowerCase();
          if (lower === "f" && textReady && !largeText) {
            return FilePreviewMessage.PressedFindShortcut();
          }
          return undefined;
        },
        { preventDefault: true },
      )
      .children(
        header,
        model.notice !== null
          ? h.div
              .attr("role", "status")
              .class(
                "px-3 py-1 text-xs",
                model.notice.tone === "success" ? "text-success-foreground" : "text-destructive",
              )
              .children(model.notice.text)
          : null,
        // apps/web's read-only notice: edits typed before access was lost are written when it
        // returns.
        readOnly && kind === "text"
          ? h.div
              .class("shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground")
              .children(
                m(msg("Read-only connection. Unsaved edits are kept until write access returns.")),
              )
          : null,
        model.save.error !== null && model.save.pending
          ? Alert(h, { variant: "error" })
              .class("m-2")
              .children(
                AlertDescription(h).children(
                  `${m(msg("Could not save file"))}. ${model.save.error}`,
                ),
              )
          : null,
        h.span.attr("aria-live", "polite").class("sr-only").children(model.announcement),
        file?.truncated === true && !(largeText && model.mediaUrl !== null)
          ? h.div
              .class(
                "border-b border-border bg-warning-surface px-3 py-1.5 text-[11px] text-warning-foreground",
              )
              .children(
                m(
                  msg`${plural(
                    { count: file.byteLength },
                    {
                      one: part`Preview limited to the first 1 MB of a ${{ formatted: new Intl.NumberFormat(h.reads.i18n.locale).format(file.byteLength) }} byte file.`,
                      other: part`Preview limited to the first 1 MB of a ${{ formatted: new Intl.NumberFormat(h.reads.i18n.locale).format(file.byteLength) }} byte file.`,
                    },
                  )}`,
                ),
              )
          : null,
        h.div.class("flex min-h-0 flex-1 overflow-hidden").children(
          h.div
            .attr(FILE_CONTENT_ATTRIBUTE, "")
            .class("flex min-w-0 flex-1 flex-col overflow-hidden")
            .children(
              // apps/web's panel focus target: opening the file focuses it, and it hands focus to
              // the editor once that attaches, so typing lands in the file, not the tree search.
              kind === "text" && writable && !largeText && sourceShownOrPlain
                ? h.div
                    .attr("tabindex", "-1")
                    .attr("data-workspace-focus-default", "")
                    .attr(FILE_CONTENT_FOCUS_ATTRIBUTE, "")
                    .attr("aria-label", m(msg("File contents")))
                    .class("sr-only")
                : null,
              findBar,
              commentForm,
              savedComments,
              body,
            ),
          // apps/web's FileExplorerPane: the workspace tree beside the file, below its header.
          props.explorerOpen
            ? h.aside
                .attr("aria-label", m(msg("File explorer")))
                .class(
                  "relative flex min-h-0 min-w-0 shrink-0 border-l border-border/60 bg-background",
                )
                .style({ width: `${model.explorerWidth}px` })
                .children(
                  ResizeHandle(h, {
                    edge: "left",
                    label: m(msg("Resize file explorer")),
                    value: model.explorerWidth,
                    min: EXPLORER_MIN_WIDTH,
                    max: EXPLORER_MAX_WIDTH,
                    siblingMin: FILE_CONTENT_MIN_WIDTH,
                    maxFraction: 0,
                    onResize: (width) => FilePreviewMessage.ResizedExplorer({ width }),
                  }),
                  FileBrowser(h, {
                    key: "explorer",
                    props: {
                      environmentId: props.environmentId,
                      cwd: props.cwd,
                      projectName: props.projectName,
                      selectedPath: props.relativePath,
                      editor: editor ?? props.editor,
                      canOpenPreview: true,
                    },
                    onEmit: (event) => {
                      switch (event._tag) {
                        case "RequestedOpenFile":
                          return FilePreviewMessage.RequestedOpenFileFromExplorer({
                            path: event.path,
                          });
                        case "RequestedOpenPreview":
                          return FilePreviewMessage.RequestedOpenPreviewFromExplorer({
                            path: event.path,
                          });
                        case "RequestedMention":
                          return FilePreviewMessage.RequestedMentionFromExplorer({
                            path: event.path,
                          });
                      }
                    },
                  }),
                )
            : null,
        ),
      );
  },
});

export const FilePreview = FilePreviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ReadFile.layer,
      RereadFile.layer,
      LiveServerConfig.layer,
      LiveRemoteOpen.layer,
      GetRemoteCapableEditors.layer,
      GetFileWriteAccess.layer,
    ),
  ),
  Component.provide(CreateFileUrl.layer),
  Component.provide(
    Layer.mergeAll(RecordFileEdit.layer, ResumeFileSave.layer).pipe(
      Layer.provideMerge(FileSaves.layer),
    ),
  ),
  Component.provide(Layer.mergeAll(OpenFileInEditor.layer, OpenRemoteEditorUrl.layer)),
);
