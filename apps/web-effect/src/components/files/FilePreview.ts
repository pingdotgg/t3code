import type * as View from "effect/ui/View";
import { editorDisplayName } from "@t3tools/client-runtime/contract-labels";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { buildRemoteOpenUrl, EditorId } from "@t3tools/contracts/editor";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { fileMarkdownBaseDir } from "../../lib/markdown/fileLinks.ts";
import { filePositionKey } from "../../lib/fileScroll.ts";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { binaryPreviewKind, filePreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { mapRangeThroughEdits, type LineEdit } from "@t3tools/shared/fileCommentRanges";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  commentEditorKey,
  commentSendShortcut,
  keybindingsOf,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../lib/keybindings.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import { EditorIcon, MENU_EDITOR_ICON } from "../editorIcons.ts";
import { storedJson } from "../../lib/storage.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  ChevronDown,
  Code2,
  Copy,
  Download,
  Eye,
  FolderTree,
  MessageCircle,
  Quote,
  SquareArrowOutUpRight,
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
import {
  buildFileReviewComment,
  fileReviewCommentMatches,
  type ReviewCommentContext,
} from "../panel/reviewCommentContext.ts";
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
import { RenderedMarkdownFind } from "./RenderedMarkdownFind.ts";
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
  GetRemoteCapableEditors,
  LiveRemoteOpen,
  OpenRemoteEditorUrl,
  type RemoteOpenState,
  storedRemoteOpenHintSeen,
} from "./remoteOpen.ts";
import { GetFileWriteAccess, reconnected, regainedWriteAccess } from "./fileAccess.ts";
import { fileReadErrorView, isHostReadRejection } from "./fileReadError.ts";
import { FileSaves, FileSaveStatus } from "./fileSaves.ts";
import {
  FILE_CONTENT_ATTRIBUTE,
  FILE_CONTENT_FOCUS_ATTRIBUTE,
  FILE_SELECTION_TOOLBAR_ATTRIBUTE,
  fileCommentSlot,
  FocusFileCommentField,
  RenderEditableFile,
  RenderReadOnlyFile,
} from "./editableFile.ts";
import { PlaceSelectionToolbar, SelectionPlacement } from "../../lib/selectionToolbar.ts";
import {
  COMMENT_ANNOTATION_ATTRIBUTE,
  DiffsContainer,
  RenderPierreFile,
} from "../../lib/pierreDiff.ts";
import { editorIconOptions, isWindowsPlatform } from "./editorIcons.ts";
import {
  contentKey,
  HtmlPage,
  MermaidFilePreview,
  PdfPage,
  usesBrowserPdfViewer,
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
import { countLineBreaks } from "./lineBreaks.ts";
import { SurfaceFailure, SurfaceLoading, SurfaceNotice, UnsupportedFile } from "./previewShared.ts";
import { type PreviewText, ReadUndecodedFileText } from "./previewText.ts";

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
  /**
   * The thread is a new-thread draft the server has not created yet: file URLs are signed for
   * `cwd` instead of the thread, as apps/web's draft-workspace-file.
   */
  draft: Schema.optional(Schema.Boolean),
  /** The panel's shown tab: only it answers the open-in-editor shortcut. True when left out. */
  active: Schema.optional(Schema.Boolean),
  /** apps/web's workspace mutation id: a change reads the file again. */
  workspaceRevision: Schema.optional(Schema.NullOr(Schema.String)),
  /** Shown over the chat to read one file: Markdown opens rendered, remembered apart. */
  dialog: Schema.optional(Schema.Boolean),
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
  /** Sessions established since the page or PDF frame opened; each loads the frame again. */
  reconnects: Schema.Number,
  /** Why the signed URL could not be made; a text file's read error is its query's. */
  urlError: Schema.NullOr(Schema.String),
  /** The client's word-wrap setting, and this tab's unsaved toggle of it, as apps/web's. */
  wordWrap: Schema.Boolean,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  showSource: Schema.Boolean,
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
  /** The workspace revision this tab last read the file at. */
  readRevision: Schema.NullOr(Schema.String),
  /** The shown image's file revision: a new one reloads it, the same one keeps it loaded. */
  imageRevision: Schema.NullOr(Schema.String),
  /** The explorer's Refresh presses, which reload an unchanged file's preview. */
  refreshes: Schema.Number,
  /** apps/web's FileSelectionToolbar: the lines a text selection covers, and where it sits. */
  textSelection: Schema.NullOr(
    Schema.Struct({ start: Schema.Number, end: Schema.Number, placement: SelectionPlacement }),
  ),
  /** Bumped to clear the editor's selection once its toolbar acted on it. */
  clearTextSelection: Schema.Number,
  /** Bumped by each Cmd/Ctrl+F the rendered Markdown takes, which opens its find. */
  findRequest: Schema.Number,
  /** apps/web's selectedFiles: the files selected in the explorer, which Save saves together. */
  selectedFiles: Schema.Array(Schema.String),
  /** The selection being saved, whose Save waits until it is done. */
  savingFiles: Schema.NullOr(Schema.Array(Schema.String)),
});
export type FilePreviewModel = typeof FilePreviewModel.Type;

const EditPosition = Schema.Struct({ line: Schema.Number, character: Schema.Number });
const LineEditSchema = Schema.Struct({
  range: Schema.Struct({ start: EditPosition, end: EditPosition }),
  text: Schema.String,
  start: Schema.Number,
  end: Schema.Number,
  lineDelta: Schema.Number,
  reachesLineEnd: Schema.Boolean,
});

export const FilePreviewMessage = UiSchema.TaggedEnum({
  ReadFileContents: {},
  ChangedWorkspaceRevision: { revision: Schema.NullOr(Schema.String) },
  SucceededCreateFileUrl: { url: Schema.String },
  SucceededCreateImageUrl: { url: Schema.String, fileRevision: Schema.NullOr(Schema.String) },
  FailedCreateFileUrl: { message: Schema.String },
  PressedRetry: {},
  RefreshedExplorerFiles: {},
  ToggledWrap: {},
  ChangedWordWrap: { wordWrap: Schema.Boolean },
  ToggledSource: {},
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
  RequestedOpenFileFromExplorer: { path: Schema.String, preview: Schema.Boolean },
  RequestedOpenPreviewFromExplorer: { path: Schema.String },
  RequestedMentionFromExplorer: { path: Schema.String },
  RequestedOpenFileFromBreadcrumbs: { path: Schema.String },
  RequestedNavigateFolderFromBreadcrumbs: { path: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  ResizedExplorer: { width: Schema.Number },
  SelectedCommentLines: { start: Schema.Number, end: Schema.Number },
  SelectedFileText: { start: Schema.Number, end: Schema.Number, placement: SelectionPlacement },
  ClearedFileText: {},
  PressedQuoteSelection: {},
  PressedCommentSelection: {},
  UpdatedComment: { text: Schema.String },
  PressedCancelComment: {},
  SubmittedComment: {},
  /** A held send or a held or modified Escape in the draft, which it claims and drops. */
  HeldCommentKey: {},
  /** apps/web's draft Quote: the lines go to the composer, with the comment if one was written. */
  PressedQuoteComment: {},
  PressedRemoveComment: { id: Schema.String },
  EditedFile: {
    contents: Schema.String,
    /** Where the editor moved each comment's line; DRAFT_COMMENT_ID is the open draft. */
    lines: Schema.Array(Schema.Struct({ id: Schema.String, lineNumber: Schema.Number })),
    /** The edit's changes, which move each comment's whole range. */
    edits: Schema.Array(LineEditSchema),
  },
  ToggledMarkdownTask: { markerOffset: Schema.Number, checked: Schema.Boolean },
  ChangedSaveStatus: { status: FileSaveStatus },
  PressedSaveOverChange: {},
  PressedDropEdits: {},
  ChangedWriteAccess: { writable: Schema.Boolean },
  PressedFindShortcut: {},
  Reconnected: {},
  ChangedExplorerSelection: { paths: Schema.Array(Schema.String) },
  PressedSaveSelection: {},
  ElapsedSelectionSaveWait: { paths: Schema.Array(Schema.String) },
  SettledSaveSelection: {
    paths: Schema.Array(Schema.String),
    failed: Schema.Array(Schema.String),
    message: Schema.String,
  },
});
export type FilePreviewMessage = typeof FilePreviewMessage.Type;

export const FilePreviewEvents = UiSchema.TaggedEnum({
  RequestedToggleExplorer: {},
  /** `preview`: the explorer's single click, whose tab the next file browsed to replaces. */
  RequestedOpenFile: { path: Schema.String, preview: Schema.optional(Schema.Boolean) },
  /** "Add to prompt" from the explorer; dragging a row carries the same mention. */
  RequestedMention: { path: Schema.String },
  /** A breadcrumb folder pressed; "" is the workspace root. */
  RequestedRevealFolder: { path: Schema.String },
  /** Selected lines went to the composer, which an overlay over the chat must not hide. */
  QuotedSelection: {},
  /** apps/web's tab dirty dot: the file has edits not yet written. */
  ChangedPendingSave: { pending: Schema.Boolean },
  /** The rendered view was picked over `line`'s reveal, so the tab stays rendered when it remounts. */
  SettledReveal: { line: Schema.Number },
});
export type FilePreviewEvents = typeof FilePreviewEvents.Type;

const sameFiles = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((path, index) => path === b[index]);

const WaitBeforeSelectionSaveToast = Command.make(
  "t3/files/WaitBeforeSelectionSaveToast",
  { args: { paths: Schema.Array(Schema.String) } },
  ({ paths }) =>
    Effect.sleep("300 millis").pipe(
      Effect.as(FilePreviewMessage.ElapsedSelectionSaveWait({ paths })),
    ),
);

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
const PdfPreview = Component.lazy("PdfPreview", () =>
  import("./PdfPreview.ts").then((module) => module.PdfPreview),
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

export const previewKindOf = (path: string): PreviewKind =>
  documentKindOf(path) ??
  binaryPreviewKind({ name: path }) ??
  (/\.pdf$/i.test(path) ? "pdf" : isFontPath(path) ? "font" : (mediaKindFromPath(path) ?? "text"));

/** A text file past the 1 MB read limit, which apps/web loads in full from its URL. */
const isLargeText = (path: string, file: FilesApi.WorkspaceFileContents | null) =>
  file !== null && file.truncated && !file.binary && previewKindOf(path) === "text";

/**
 * apps/web's document preview of a file the server would not read as text: a text-like name
 * (say a CSV that is not UTF-8) still shows its text, read from a download URL.
 */
const showsUndecodedText = (path: string) => {
  const kind = filePreviewKind({ name: path });
  return (
    previewKindOf(path) === "text" &&
    (kind === "text" || kind === "markdown" || kind === "mermaid" || kind === "html")
  );
};

/** The thread a file URL is signed for; none for a draft, whose thread does not exist yet. */
const urlThreadId = (props: FilePreviewProps) =>
  props.draft === true ? null : (props.threadId ?? null);

/** The text an undecodable file shows; a rendered HTML page loads its URL instead. */
const undecodedArgs = (
  props: FilePreviewProps,
  model: Pick<FilePreviewModel, "showSource" | "revealHandled">,
  file: FilesApi.WorkspaceFileContents | null,
) =>
  file?.binary === true &&
  showsUndecodedText(props.relativePath) &&
  !showsPage(props.relativePath, sourceShownOf(props, model))
    ? { ...fileArgs(props), threadId: urlThreadId(props) }
    : undefined;

const undecodedOf = (result: AsyncResult.AsyncResult<PreviewText, unknown>) =>
  Option.getOrNull(AsyncResult.value(result));

export class CreateFileUrl extends Command.Service<CreateFileUrl>()("t3/files/CreateFileUrl", {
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

export class CreateImageUrl extends Command.Service<CreateImageUrl>()("t3/files/CreateImageUrl", {
  args: { threadId: Schema.NullOr(ThreadId), cwd: Schema.String, relativePath: Schema.String },
  success: FilePreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return (input) =>
        files.createImageUrl(input).pipe(
          Effect.match({
            onSuccess: ({ url, fileRevision }) =>
              FilePreviewMessage.SucceededCreateImageUrl({ url, fileRevision }),
            onFailure: (error) =>
              FilePreviewMessage.FailedCreateFileUrl({ message: FilesApi.filesErrorText(error) }),
          }),
        );
    }),
  );
}

/** The text file's tab read again: its Try again button. */
export class RereadFile extends Command.Service<RereadFile>()("t3/files/RereadFile", {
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
      return ({ environmentId, cwd, relativePath, previous, contents }) =>
        saves.change({ environmentId, cwd, relativePath }, contents, previous.contents);
    }),
  );
}

/** The person's edits win over the file's change on disk, for one write. */
export class SaveOverFileChange extends Command.Service<SaveOverFileChange>()(
  "t3/files/SaveOverFileChange",
  { args: ReadFile.args },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const saves = yield* FileSaves;
      return (target) => saves.saveOver(target);
    }),
  );
}

/** The person takes the file's text on disk: the edits are dropped and the file read again. */
export class DropFileEdits extends Command.Service<DropFileEdits>()("t3/files/DropFileEdits", {
  args: ReadFile.args,
  invalidates: (args) => [ReadFile.entry(args)],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const saves = yield* FileSaves;
      return (target) => saves.discard(target);
    }),
  );
}

/** Write access came back: unsaved edits are written again, as apps/web's session recovers. */
export class ResumeFileSave extends Command.Service<ResumeFileSave>()("t3/files/ResumeFileSave", {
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
  if (id !== "file-manager") return editorDisplayName(id, m);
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

const positionKeyOf = (
  props: Pick<FilePreviewProps, "environmentId" | "threadId" | "cwd" | "relativePath">,
) => filePositionKey(props.environmentId, props.threadId ?? "", props.cwd, props.relativePath);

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
const createMediaUrl = (props: FilePreviewProps) => {
  const args = { threadId: urlThreadId(props), cwd: props.cwd, relativePath: props.relativePath };
  return previewKindOf(props.relativePath) === "image"
    ? CreateImageUrl.make(args)
    : CreateFileUrl.make(args);
};

/** apps/web's image revision suffix, so the browser cannot reuse a replaced file's bytes. */
const revisionedImageUrl = (url: string, fileRevision: string | null, workspace: string | null) => {
  const revision = fileRevision ?? workspace;
  if (revision === null) return url;
  const name = fileRevision === null ? "workspace-revision" : "file-revision";
  return `${url}${url.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(revision)}`;
};

/** A URL the explorer's Refresh minted again, made distinct so the browser loads it anew. */
const refreshedUrl = (url: string, refreshes: number) =>
  refreshes === 0 ? url : `${url}${url.includes("?") ? "&" : "?"}refresh=${refreshes}`;

/** The file's text, or the last read while a newer one loads. */
// A read the host rejected drops the kept contents, or the editor's autosave would write the file
// the agent renamed or deleted back.
const fileOf = (result: AsyncResult.AsyncResult<FilesApi.WorkspaceFileContents, unknown>) =>
  AsyncResult.isFailure(result) && Option.exists(AsyncResult.error(result), isHostReadRejection)
    ? null
    : Option.getOrNull(AsyncResult.value(result));

/** The thread composer's draft key, which holds review comments; "" without a thread. */
const reviewKeyOf = (props: FilePreviewProps) =>
  props.threadId === undefined || props.threadId.length === 0
    ? ""
    : threadReviewCommentsKey(props.environmentId, props.threadId);

/** The open draft's id among the editor's comment lines. */
const DRAFT_COMMENT_ID = "draft";

const fileSectionOf = (path: string) => `file:${path}`;

/** The open draft keeps its span and ends on the line the editor moved it to. */
const movedLines = (start: number, end: number, lineNumber: number | undefined) =>
  lineNumber === undefined || lineNumber === end
    ? { start, end }
    : { start: Math.max(1, lineNumber - (end - start)), end: lineNumber };

/** Whether a comment shows under its lines: quotes never do, nor comments whose code changed. */
const showsFileComment = (comment: ReviewCommentContext, path: string, contents: string) =>
  comment.sectionId === fileSectionOf(path) &&
  comment.text.length > 0 &&
  fileReviewCommentMatches(comment, contents);

/**
 * apps/web's remapFileCommentAnnotations: this file's shown comments, rebuilt from the edited text
 * at their ranges moved through `edits`, where they changed. A comment whose lines the edit removed
 * keeps its range, so it hides until an undo brings its code back.
 */
const remappedFileComments = (
  comments: ReadonlyArray<ReviewCommentContext>,
  path: string,
  previous: string,
  contents: string,
  edits: ReadonlyArray<LineEdit>,
) =>
  comments.flatMap((comment) => {
    if (!showsFileComment(comment, path, previous)) return [];
    const { startLine, endLine, deleted } = mapRangeThroughEdits(
      { startLine: comment.startIndex + 1, endLine: comment.endIndex + 1 },
      edits,
    );
    if (deleted) return [];
    const next = buildFileReviewComment({
      id: comment.id,
      filePath: path,
      startLine,
      endLine,
      text: comment.text,
      contents,
    });
    return next.startIndex === comment.startIndex &&
      next.endIndex === comment.endIndex &&
      next.diff === comment.diff
      ? []
      : [next];
  });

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

type FileCommentEntry =
  | { readonly kind: "comment"; readonly comment: ReviewCommentContext }
  | { readonly kind: "draft"; readonly draft: typeof CommentDraft.Type };

/** apps/web's DiffCommentAnnotation entries under one file line, in Pierre's slot there. */
const fileCommentGroupView = (
  h: Html.H<FilePreviewMessage>,
  m: M,
  lineNumber: number,
  entries: ReadonlyArray<FileCommentEntry>,
) =>
  h.div
    // Keyed by its first comment, so a group the editor moves keeps its elements and focus.
    .key(entries[0]?.kind === "comment" ? entries[0].comment.id : DRAFT_COMMENT_ID)
    .attr("slot", fileCommentSlot(lineNumber))
    .class("block py-1")
    .children(
      entries.map((entry) =>
        entry.kind === "draft"
          ? fileCommentDraftView(h, m, entry.draft)
          : h.div
              .key(entry.comment.id)
              .attr(COMMENT_ANNOTATION_ATTRIBUTE, "")
              .class(
                "group/comment flex min-w-0 items-start gap-2.5 border-s-2 border-primary/55 bg-primary/[0.045] px-3 py-2.5 font-sans text-foreground selection:bg-primary selection:text-primary-foreground",
              )
              .children(
                LucideIcon(h, MessageCircle, { size: 14 }).attr(
                  "class",
                  "size-3.5 h-5 shrink-0 text-primary/70",
                ),
                h.p
                  .attr("dir", markdownProseDirection(entry.comment.text))
                  .class("min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap text-sm leading-5")
                  .children(entry.comment.text),
                h.span
                  .class(
                    "-my-1 -mr-1 flex shrink-0 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 max-sm:opacity-100",
                  )
                  .children(
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-xs",
                      onPress: FilePreviewMessage.PressedRemoveComment({ id: entry.comment.id }),
                    })
                      .attr("aria-label", m(msg("Delete comment")))
                      .children(LucideIcon(h, Trash2, { size: 12 }).attr("class", "size-3")),
                  ),
              ),
      ),
    );

/** apps/web's FileSelectionToolbar: Quote and Comment beside a text selection in the file. */
/** apps/web's ChunkedMarkdown list: arrow and page keys scroll the focused preview, which F6 and
 * opening the file land on. */
const markdownScroller = (h: Html.H<FilePreviewMessage>) =>
  h.div
    .attr("tabindex", "-1")
    .attr("data-workspace-focus-default", "")
    .attr(FILE_CONTENT_FOCUS_ATTRIBUTE, "")
    .class("min-h-0 flex-1 overflow-y-auto outline-none");

const fileSelectionToolbar = (
  h: Html.H<FilePreviewMessage>,
  m: M,
  placement: SelectionPlacement,
  // apps/web's read-only source offers only Quote.
  commentable = true,
) =>
  h.div
    .key("file-selection-toolbar")
    .attr("role", "toolbar")
    .attr("aria-label", m(msg("Selection actions")))
    .attr(FILE_SELECTION_TOOLBAR_ATTRIBUTE, "")
    .class(
      "fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg",
    )
    .onMount(PlaceSelectionToolbar({ placement, actions: commentable ? "quote:comment" : "quote" }))
    // A press would collapse the selection before its click acts on it.
    .on("pointerdown", () => undefined, { preventDefault: "always" })
    .on(
      "keydown",
      ({ key, composing }) =>
        key === "Escape" && !composing ? FilePreviewMessage.ClearedFileText() : undefined,
      { preventDefault: true },
    )
    .children(
      Button(h, {
        size: "sm",
        variant: "ghost",
        onPress: FilePreviewMessage.PressedQuoteSelection(),
      })
        .attr("aria-label", m(msg("Quote selection in composer")))
        .children(
          LucideIcon(h, Quote).attr("aria-hidden", "true"),
          m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`),
        ),
      commentable &&
        Button(h, {
          size: "sm",
          variant: "ghost",
          onPress: FilePreviewMessage.PressedCommentSelection(),
        })
          .attr("aria-label", m(msg("Comment on selection")))
          .children(
            LucideIcon(h, MessageCircle).attr("aria-hidden", "true"),
            m(msg({ context: "verb, adds a comment on selected code" })`Comment`),
          ),
    );

/** The draft as a review comment; a Quote takes it without a comment, a Comment needs one. */
const draftReviewComment = (
  props: FilePreviewProps,
  draft: typeof CommentDraft.Type | null,
  contents: string | undefined,
  taken: ReadonlyArray<{ readonly id: string }>,
  allowEmpty: boolean,
) =>
  draft === null || contents === undefined || (!allowEmpty && draft.text.trim().length === 0)
    ? null
    : buildFileReviewComment({
        id: fileCommentId(props.relativePath, draft, taken),
        filePath: props.relativePath,
        startLine: draft.start,
        endLine: draft.end,
        text: draft.text,
        contents,
      });

/** apps/web's DiffCommentAnnotation draft: ⌘/Ctrl+Enter comments, Escape cancels. */
const fileCommentDraftView = (
  h: Html.H<FilePreviewMessage>,
  m: M,
  draft: typeof CommentDraft.Type,
) =>
  h.div
    .key(DRAFT_COMMENT_ID)
    .attr(COMMENT_ANNOTATION_ATTRIBUTE, "")
    .class(
      "px-3 py-2 font-sans text-foreground caret-foreground selection:bg-primary selection:text-primary-foreground",
    )
    .children(
      Textarea(h, { size: "sm" })
        .onMount(FocusFileCommentField({}))
        .attr(
          "aria-label",
          m(
            msg`Comment on lines ${{
              rangeLabel:
                draft.start === draft.end
                  ? `L${draft.start}`
                  : m(msg`L${{ start: String(draft.start) }} to L${{ end: String(draft.end) }}`),
            }}`,
          ),
        )
        .attr("placeholder", m(msg("Add a comment…")))
        .attr("dir", markdownProseDirection(draft.text))
        .attr("rows", "3")
        .value(draft.text)
        .on("input", ({ value }) => FilePreviewMessage.UpdatedComment({ text: value }))
        .on(
          "keydown",
          (press) => {
            const action = press.composing ? null : commentEditorKey(press);
            return action === "send"
              ? FilePreviewMessage.SubmittedComment()
              : action === "cancel"
                ? FilePreviewMessage.PressedCancelComment()
                : action === "held"
                  ? FilePreviewMessage.HeldCommentKey()
                  : undefined;
          },
          { preventDefault: true },
        ),
      h.div.class("mt-1.5 flex flex-wrap items-center gap-1").children(
        h.span
          .class("mr-auto text-3xs text-muted-foreground/70")
          .children(m(msg`${{ shortcut: commentSendShortcut() }} to add to draft`)),
        Button(h, {
          variant: "ghost-muted",
          size: "xs",
          onPress: FilePreviewMessage.PressedCancelComment(),
        }).children(m(msg("Cancel"))),
        Button(h, {
          size: "xs",
          variant: "outline",
          onPress: FilePreviewMessage.PressedQuoteComment(),
        }).children(
          LucideIcon(h, Quote, { size: 12 }).attr("class", "size-3"),
          m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`),
        ),
        Button(h, {
          size: "xs",
          onPress: FilePreviewMessage.SubmittedComment(),
          disabled: draft.text.trim().length === 0,
        }).children(m(msg({ context: "verb, submit button" })`Comment`)),
      ),
    );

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
    // The thread composer's draft comments; this file's sit under their lines.
    reviewComments: {
      provider: DraftReviewComments,
      select: (_model, props) => reviewKeyOf(props),
    },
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
    undecoded: {
      query: ReadUndecodedFileText,
      args: ({ props, model, queries }) => undecodedArgs(props, model, fileOf(queries.file)),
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
    const showSource = !prefersRendered(renderedOf($.props.relativePath), $.props.dialog === true);
    const sourceShown = sourceShownOf($.props, { showSource, revealHandled: 0 });
    const step = $.set({
      mediaUrl: null,
      reconnects: 0,
      urlError: null,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      showSource,
      copied: false,
      notice: null,
      commentDraft: null,
      base: null,
      edited: null,
      save: { pending: false, error: null, changedOnDisk: false, overwriting: false },
      revealHandled: 0,
      announcement: "",
      editor: storedEditor.readOr($.props.editor),
      editorMenuOpen: false,
      remoteHintSeen: storedRemoteOpenHintSeen.readOr(false),
      tooltip: null,
      explorerWidth: storedExplorerWidth.readOr(EXPLORER_DEFAULT_WIDTH),
      readRevision: $.props.workspaceRevision ?? null,
      imageRevision: null,
      refreshes: 0,
      textSelection: null,
      clearTextSelection: 0,
      findRequest: 0,
      selectedFiles: [],
      savingFiles: null,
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
      // A reload can remove the draft's line; the hidden draft would keep commenting off. Lone
      // CR breaks lines too, as the editor counts them.
      const step = replace
        ? $.evolve({
            base: file.contents,
            edited: null,
            commentDraft: (draft) =>
              draft !== null && draft.end > countLineBreaks(file.contents) + 1 ? null : draft,
          })
        : $;
      return isLargeText($.props.relativePath, file) && $.model.mediaUrl === null
        ? step.run(
            CreateFileUrl.make({
              threadId: urlThreadId($.props),
              cwd: $.props.cwd,
              relativePath: $.props.relativePath,
              download: true,
            }),
          )
        : step;
    },
    SucceededCreateFileUrl: ($, { url }) =>
      $.evolve({ mediaUrl: refreshedUrl(url, $.model.refreshes), urlError: null }),
    SucceededCreateImageUrl: ($, { url, fileRevision }) =>
      $.model.mediaUrl !== null && fileRevision !== null && fileRevision === $.model.imageRevision
        ? $.evolve({ urlError: null })
        : $.evolve({
            mediaUrl: refreshedUrl(
              revisionedImageUrl(url, fileRevision, $.model.readRevision),
              $.model.refreshes,
            ),
            imageRevision: fileRevision,
            urlError: null,
          }),
    FailedCreateFileUrl: ($, { message }) => $.evolve({ urlError: message }),
    // apps/web's revisioned file query: the agent may have changed the workspace since the read.
    // An image mints its URL again, and reloads only if the file changed.
    ChangedWorkspaceRevision: ($, { revision }) =>
      revision === $.model.readRevision
        ? $.model
        : $.evolve({ readRevision: revision }).run(
            previewKindOf($.props.relativePath) === "image"
              ? createMediaUrl($.props)
              : RereadFile.make(fileArgs($.props)),
          ),
    PressedRetry: ($) =>
      previewKindOf($.props.relativePath) === "text"
        ? $.evolve({ mediaUrl: null, urlError: null }).run(
            RereadFile.make(fileArgs($.props)),
            ...(showsPage($.props.relativePath, sourceShownOf($.props, $.model))
              ? [createMediaUrl($.props)]
              : []),
          )
        : $.evolve({ mediaUrl: null, urlError: null }).run(createMediaUrl($.props)),
    // apps/web's onRefreshSelectedFile: a text file reads again, and a page, image or media
    // preview loads again even when its file is unchanged.
    RefreshedExplorerFiles: ($) => {
      const next = $.evolve({ refreshes: $.model.refreshes + 1, imageRevision: null });
      return previewKindOf($.props.relativePath) === "text"
        ? next.run(
            RereadFile.make(fileArgs($.props)),
            ...(showsPage($.props.relativePath, sourceShownOf($.props, $.model))
              ? [createMediaUrl($.props)]
              : []),
          )
        : next.run(createMediaUrl($.props));
    },
    ToggledWrap: ($) => $.evolve({ wrapOverride: !wrapOf($.model) }),
    ChangedWordWrap: ($, { wordWrap }) => $.evolve({ wordWrap }),
    ToggledSource: ($) => {
      const showSource = !sourceShownOf($.props, $.model);
      // apps/web's document preview keeps an undecodable file's toggle to itself.
      const save =
        fileOf($.queries.file)?.binary === true
          ? null
          : saveRendered(renderedOf($.props.relativePath), !showSource, $.props.dialog === true);
      const page =
        showsPage($.props.relativePath, showSource) && $.model.mediaUrl === null
          ? createMediaUrl($.props)
          : null;
      const step = $.evolve({ showSource, revealHandled: $.props.revealLine }).run(
        ...(save === null ? [] : [save]),
        ...(page === null ? [] : [page]),
      );
      return !showSource && $.props.revealLine > 0
        ? step.emit(FilePreviewEvents.SettledReveal({ line: $.props.revealLine }))
        : step;
    },
    PressedCopyContents: ($) => {
      const file = fileOf($.queries.file);
      const text = file?.binary === true ? undecodedOf($.queries.undecoded)?.text : file?.contents;
      return text === undefined ? $ : $.evolve({ copied: true }).run(CopyText.make({ text }));
    },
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
    RequestedOpenFileFromExplorer: ($, { path, preview }) =>
      $.emit(FilePreviewEvents.RequestedOpenFile({ path, preview })),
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
    ChangedExplorerSelection: ($, { paths }) =>
      sameFiles(paths, $.model.selectedFiles) ? $.model : $.evolve({ selectedFiles: paths }),
    // apps/web's useFileDownload over the selection: a file on this computer is usually saved
    // before a toast could be read, so only it waits before showing one.
    PressedSaveSelection: ($) => {
      const paths = $.model.selectedFiles;
      if ($.model.savingFiles !== null && sameFiles($.model.savingFiles, paths)) return $.model;
      const local = Option.match(AsyncResult.value($.queries.remoteOpen), {
        onNone: () => false,
        onSome: ({ state }) => state.mode === "local-exec",
      });
      const step = $.evolve({ savingFiles: paths });
      return (
        local
          ? step.run(WaitBeforeSelectionSaveToast.make({ paths }))
          : step.send(Toast.Owner, downloadToast($.reads.i18n.locale, paths.length))
      ).run(
        DownloadWorkspaceFile.make({ cwd: $.props.cwd, relativePaths: paths }).pipe(
          Command.map(({ failed, message }) =>
            FilePreviewMessage.SettledSaveSelection({ paths, failed, message }),
          ),
        ),
      );
    },
    ElapsedSelectionSaveWait: ($, { paths }) =>
      $.model.savingFiles !== null && sameFiles($.model.savingFiles, paths)
        ? $.send(Toast.Owner, downloadToast($.reads.i18n.locale, paths.length))
        : $.model,
    SettledSaveSelection: ($, { paths, failed, message }) => {
      const step = $.evolve({
        savingFiles: (saving) => (saving !== null && sameFiles(saving, paths) ? null : saving),
      });
      return failed.length === 0
        ? step.send(Toast.Owner, Toast.close(DOWNLOAD_TOAST))
        : step.send(Toast.Owner, downloadFailedToast($.reads.i18n.locale, message, failed));
    },
    SelectedCommentLines: ($, { start, end }) =>
      $.evolve({ commentDraft: { start, end, text: "" }, textSelection: null }),
    SelectedFileText: ($, selection) => $.evolve({ textSelection: selection }),
    ClearedFileText: ($) =>
      $.model.textSelection === null ? $ : $.evolve({ textSelection: null }),
    // apps/web's quoteSelectedRange: the lines go to the composer as a file excerpt.
    PressedQuoteSelection: ($) => {
      const selection = $.model.textSelection;
      const comment =
        selection === null
          ? null
          : draftReviewComment(
              $.props,
              { start: selection.start, end: selection.end, text: "" },
              $.model.edited ?? fileOf($.queries.file)?.contents,
              $.reads.reviewComments,
              true,
            );
      return comment === null
        ? $
        : $.evolve({
            textSelection: null,
            clearTextSelection: (request) => request + 1,
          })
            .run(AddReviewComment.make({ key: reviewKeyOf($.props), comment }))
            .emit(FilePreviewEvents.QuotedSelection());
    },
    // apps/web's commentSelectedRange: a draft opens on the selected lines.
    PressedCommentSelection: ($) => {
      const selection = $.model.textSelection;
      return selection === null
        ? $
        : $.evolve({
            textSelection: null,
            commentDraft: { start: selection.start, end: selection.end, text: "" },
          });
    },
    UpdatedComment: ($, { text }) =>
      $.evolve({ commentDraft: (draft) => (draft === null ? null : { ...draft, text }) }),
    PressedCancelComment: ($) => $.evolve({ commentDraft: null }),
    HeldCommentKey: ($) => $,
    SubmittedComment: ($) => {
      const comment = draftReviewComment(
        $.props,
        $.model.commentDraft,
        $.model.edited ?? fileOf($.queries.file)?.contents,
        $.reads.reviewComments,
        false,
      );
      return comment === null
        ? $
        : $.evolve({ commentDraft: null }).run(
            AddReviewComment.make({ key: reviewKeyOf($.props), comment }),
          );
    },
    PressedQuoteComment: ($) => {
      const comment = draftReviewComment(
        $.props,
        $.model.commentDraft,
        $.model.edited ?? fileOf($.queries.file)?.contents,
        $.reads.reviewComments,
        true,
      );
      if (comment === null) return $;
      const step = $.evolve({ commentDraft: null }).run(
        AddReviewComment.make({ key: reviewKeyOf($.props), comment }),
      );
      // apps/web's quoteAnnotationEntry: written text comments in place; a bare quote goes to
      // the composer like a selection's.
      return comment.text.trim().length === 0
        ? step.emit(FilePreviewEvents.QuotedSelection())
        : step;
    },
    PressedRemoveComment: ($, { id }) =>
      $.run(RemoveReviewComment.make({ key: reviewKeyOf($.props), id })),
    EditedFile: ($, { contents, lines, edits }) => {
      const previous = fileOf($.queries.file);
      if (previous === null) return $;
      // apps/web's handleEditChange: comments follow their lines and quote the edited text.
      const moved = new Map(lines.map(({ id, lineNumber }) => [id, lineNumber]));
      const key = reviewKeyOf($.props);
      const comments =
        key === ""
          ? []
          : remappedFileComments(
              $.reads.reviewComments,
              $.props.relativePath,
              $.model.edited ?? previous.contents,
              contents,
              edits,
            );
      const step = $.evolve({
        edited: contents,
        save: (save) => ({ ...save, pending: true }),
        commentDraft: (draft) =>
          draft === null
            ? null
            : { ...draft, ...movedLines(draft.start, draft.end, moved.get(DRAFT_COMMENT_ID)) },
      });
      const recorded = step.run(
        RecordFileEdit.make({ ...fileArgs($.props), previous, contents }),
        ...comments.map((comment) => AddReviewComment.make({ key, comment })),
      );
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
    ChangedSaveStatus: ($, { status }) => {
      const step = $.evolve({ save: status }).emit(
        FilePreviewEvents.ChangedPendingSave({ pending: status.pending }),
      );
      // Reads the change on disk, which the edits keep covering until the person chooses.
      return status.changedOnDisk && !$.model.save.changedOnDisk
        ? step.run(RereadFile.make(fileArgs($.props)))
        : step;
    },
    PressedSaveOverChange: ($) => $.run(SaveOverFileChange.make(fileArgs($.props))),
    PressedDropEdits: ($) =>
      $.evolve({
        save: { pending: false, error: null, changedOnDisk: false, overwriting: false },
      })
        .run(DropFileEdits.make(fileArgs($.props)))
        .emit(FilePreviewEvents.ChangedPendingSave({ pending: false })),
    ChangedWriteAccess: ($, { writable }) =>
      writable && $.model.save.pending ? $.run(ResumeFileSave.make(fileArgs($.props))) : $,
    PressedFindShortcut: ($) => $.evolve({ findRequest: (request) => request + 1 }),
    Reconnected: ($) => $.evolve({ reconnects: (count) => count + 1 }),
  },
  subscriptions: ({ props, model, queries }) => [
    (previewKindOf(props.relativePath) === "text" ||
      previewKindOf(props.relativePath) === "image") &&
      Subscription.make("workspaceRevision", [props.workspaceRevision ?? null], () =>
        Stream.make(
          FilePreviewMessage.ChangedWorkspaceRevision({
            revision: props.workspaceRevision ?? null,
          }),
        ),
      ),
    // apps/web's WorkspaceBrowserPreview: a frame tells no cut page from a whole one, so an open
    // page or PDF frame loads again once the connection is back.
    model.mediaUrl !== null &&
      (showsPage(props.relativePath, sourceShownOf(props, model)) ||
        previewKindOf(props.relativePath) === "pdf") &&
      Subscription.make("reconnected", [props.environmentId], ([environmentId]) =>
        reconnected(environmentId).pipe(Stream.map(() => FilePreviewMessage.Reconnected())),
      ),
    // A save that failed while disconnected retries once the host grants writes again.
    model.save.pending &&
      Subscription.make("regainedWriteAccess", [props.environmentId], ([environmentId]) =>
        regainedWriteAccess(environmentId).pipe(
          Stream.map(() => FilePreviewMessage.ChangedWriteAccess({ writable: true })),
        ),
      ),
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
    const textReady = file !== null && !file.binary;
    // A file the server would not read as text, shown from its download, as apps/web's.
    const undecodable = file !== null && file.binary && showsUndecodedText(props.relativePath);
    const undecoded = undecodable ? undecodedOf(h.queries.undecoded) : null;
    // apps/web's isLocalFile: on the environment's own machine a preview has no download limit.
    const isLocalFile = Option.match(AsyncResult.value(h.queries.remoteOpen), {
      onNone: () => false,
      onSome: ({ state }) => state.mode === "local-exec",
    });
    // The browser's PDF viewer has its own Save, and the in-app one shows it in its toolbar.
    const rendersOwnSave = kind === "pdf";
    // apps/web: with more than the open file selected in the explorer, Save saves them all.
    const savesSelection = props.explorerOpen && model.selectedFiles.length > 1;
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
                    editor === null
                      ? icon(SquareArrowOutUpRight)
                      : EditorIcon(h, editor, "size-3.5"),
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
    const largeMarkdown =
      rendered === "markdown" &&
      !sourceShown &&
      file !== null &&
      file.byteLength <= MARKDOWN_RENDER_MAX_BYTES;
    // apps/web's RenderedMarkdownFind: Cmd/Ctrl+F searches rendered Markdown, from the file or its
    // header; the explorer beside it keeps its own search.
    const findable =
      rendered === "markdown" &&
      !sourceShown &&
      model.urlError === null &&
      readError === null &&
      (!largeText || largeMarkdown);
    const keybindings = keybindingsOf(h.queries.config);
    const findKey = (press: Html.KeyPayload) =>
      findable &&
      !press.composing &&
      resolveShortcutCommand(press, { keybindings, context: { previewFocus: true } }) ===
        "preview.find"
        ? FilePreviewMessage.PressedFindShortcut()
        : undefined;
    const withFind = <R>(content: View.Content<FilePreviewMessage, R>) =>
      RenderedMarkdownFind(h, {
        key: `find:${props.relativePath}`,
        props: { request: model.findRequest, keybindings },
        slots: { content },
      });
    // apps/web's file subheader, inline in the right panel: path, then the file's actions.
    const header = h.div
      .attr("data-surface-subheader", "")
      .class(SUBHEADER_CLASS)
      .on("keydown", findKey, { preventDefault: true })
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
        kind === "text" && (rendered === null || sourceShown)
          ? IconToggle(h, tips, {
              id: "wrap",
              label: wrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
              pressed: wrap,
              onToggle: FilePreviewMessage.ToggledWrap(),
              children: icon(TextWrap),
            })
          : null,
        // apps/web renders Markdown up to 64 MB; a notebook has no source view.
        rendered !== null &&
          rendered !== "notebook" &&
          file !== null &&
          (textReady || undecodable) &&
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
        (textReady && !file.truncated) || undecoded !== null
          ? IconButton(h, tips, {
              id: "copy",
              label: model.copied
                ? m(msg("Copied"))
                : undecoded?.truncated === true
                  ? m(msg("Copy preview"))
                  : m(msg("Copy contents")),
              onPress: FilePreviewMessage.PressedCopyContents(),
              children: model.copied ? Icons.check(h, 13) : icon(Copy),
            })
          : null,
        // apps/web's Save file, and a large file's Copy that reads it whole. Documents and
        // binaries keep theirs here too, with no second header row of their own.
        savesSelection
          ? IconButton(h, tips, {
              id: "save-selection",
              label: m(
                msg`${plural({ count: model.selectedFiles.length }, { one: part`Save ${{ count: model.selectedFiles.length }} file`, other: part`Save ${{ count: model.selectedFiles.length }} files` })}`,
              ),
              onPress: FilePreviewMessage.PressedSaveSelection(),
              disabled:
                model.savingFiles !== null && sameFiles(model.savingFiles, model.selectedFiles),
              children: icon(Download),
            })
          : null,
        rendersOwnSave
          ? null
          : FileSaveActions(h, {
              key: "save",
              props: {
                threadId: urlThreadId(props),
                cwd: props.cwd,
                relativePath: props.relativePath,
                copyUrl: largeText ? model.mediaUrl : null,
                hideSave: savesSelection,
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

    // apps/web's file comment annotations: this file's comments and the open draft, grouped
    // under the line each ends on and projected into Pierre's slot there.
    const draft = model.commentDraft;
    const commentGroups = new Map<number, Array<FileCommentEntry>>();
    // apps/web's restoreFileCommentAnnotations: a comment whose code moved or changed is left
    // out, as the next edit would requote it.
    const shownContents = model.edited ?? fileOf(h.queries.file)?.contents ?? "";
    for (const comment of h.reads.reviewComments) {
      if (!showsFileComment(comment, props.relativePath, shownContents)) continue;
      const line = comment.endIndex + 1;
      commentGroups.set(line, [...(commentGroups.get(line) ?? []), { kind: "comment", comment }]);
    }
    if (draft !== null) {
      commentGroups.set(draft.end, [
        ...(commentGroups.get(draft.end) ?? []),
        { kind: "draft", draft },
      ]);
    }
    const commentSlots = [...commentGroups].map(([lineNumber, entries]) => ({
      lineNumber,
      ids: entries.map((entry) => (entry.kind === "draft" ? DRAFT_COMMENT_ID : entry.comment.id)),
    }));
    const commentViews = [...commentGroups].map(([lineNumber, entries]) =>
      fileCommentGroupView(h, m, lineNumber, entries),
    );

    const mediaOf = (url: string) => {
      const viewer = { url, name: props.relativePath, theme: props.theme, isLocalFile };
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
              environmentId: props.environmentId,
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
          return usesBrowserPdfViewer(isLocalFile)
            ? PdfPage(h, props.relativePath, url, model.reconnects)
            : PdfPreview(h, {
                fallback,
                key: `pdf:${url}`,
                props: {
                  url,
                  name: props.relativePath,
                  isLocalFile,
                  positionKey: JSON.stringify([props.environmentId, props.cwd, props.relativePath]),
                  reconnects: model.reconnects,
                  keybindings,
                  save: {
                    threadId: urlThreadId(props),
                    cwd: props.cwd,
                    relativePath: props.relativePath,
                  },
                },
              });
      }
    };
    const largeTextView = (url: string, preview: FilesApi.WorkspaceFileContents) =>
      LargeTextPreview(h, {
        fallback: () => SurfaceLoading(h, m),
        key: `large:${url}:${rendered === "table" && !sourceShown}:${largeMarkdown}`,
        props: {
          url,
          name: props.relativePath,
          preview: preview.contents,
          sizeBytes: preview.byteLength,
          isLocalFile,
          theme: props.theme,
          wrap,
          delimiter:
            rendered === "table" && !sourceShown
              ? filePreviewDelimiter({ name: props.relativePath })
              : null,
          markdownCwd: largeMarkdown ? props.cwd : null,
          ...(largeMarkdown && props.cwd
            ? { markdownBaseDir: fileMarkdownBaseDir(props.cwd, props.relativePath) }
            : {}),
          ...(props.threadId ? { threadId: props.threadId } : {}),
          ...(largeMarkdown
            ? {
                findRequest: model.findRequest,
                keybindings,
                positionKey: positionKeyOf(props),
              }
            : {}),
        },
      });
    // A truncated text file is never editable, so its full view replaces the source view.
    const media =
      model.mediaUrl === null
        ? null
        : largeText && file !== null
          ? largeTextView(model.mediaUrl, file)
          : mediaOf(model.mediaUrl);

    // Rendered views that replace a large file's text view: the page loads from its URL, and a
    // diagram draws from the first megabyte, as apps/web's.
    const page =
      rendered === "html" && !sourceShown
        ? model.mediaUrl === null
          ? SurfaceLoading(h, m)
          : HtmlPage(
              h,
              props.relativePath,
              model.mediaUrl,
              JSON.stringify([props.environmentId, props.threadId, props.cwd, props.relativePath]),
              model.reconnects,
            )
        : rendered === "mermaid" && !sourceShown && textReady
          ? MermaidFilePreview(h, { key: "mermaid", props: { text: file.contents } })
          : rendered === "mermaid" && !sourceShown && undecoded !== null
            ? MermaidFilePreview(h, { key: "mermaid", props: { text: undecoded.text } })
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
    // apps/web's document preview of an undecodable text file: its table or Markdown, or its
    // read-only source.
    const undecodedView = () => {
      if (undecoded === null) {
        return Option.match(AsyncResult.error(h.queries.undecoded), {
          onSome: (failure) => SurfaceFailure(h, m, resolveMarkedText(failure.message, m)),
          onNone: () => SurfaceLoading(h, m),
        });
      }
      if (rendered === "table" && !sourceShown) {
        return LargeTextPreview(h, {
          fallback: () => SurfaceLoading(h, m),
          key: `undecoded-table:${props.relativePath}`,
          props: {
            url: "",
            text: undecoded.text,
            name: props.relativePath,
            preview: "",
            sizeBytes: new TextEncoder().encode(undecoded.text).length,
            theme: props.theme,
            wrap,
            delimiter: filePreviewDelimiter({ name: props.relativePath }),
            markdownCwd: null,
          },
        });
      }
      if (rendered === "markdown" && !sourceShown) {
        return withFind(
          markdownScroller(h).children(
            ChatMarkdown(h, {
              key: "undecoded-markdown",
              props: {
                markdown: undecoded.text,
                theme: props.theme,
                className: "t3-words-markdown t3-chat-markdown mx-auto max-w-4xl px-6 py-5",
                findText: false,
                ...(props.cwd
                  ? { cwd: props.cwd, baseDir: fileMarkdownBaseDir(props.cwd, props.relativePath) }
                  : {}),
                ...(props.threadId ? { threadId: props.threadId } : {}),
              },
            }),
          ),
        );
      }
      return h.div
        .attr("aria-label", m(msg("File contents")))
        .key("undecoded-src")
        .class("flex min-h-0 flex-1 flex-col bg-background")
        .children(
          h.pre.class("sr-only").children(undecoded.text.slice(0, 20000)),
          h.div
            .attr("aria-keyshortcuts", "Space Shift+Space")
            .class("t3-pierre-diff min-h-0 flex-1 overflow-auto outline-none")
            .onMount(
              RenderPierreFile({
                fileName: props.relativePath,
                contents: undecoded.text,
                theme: props.theme,
                wrap,
              }),
            ),
        );
    };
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
                      ? undecodable
                        ? undecodedView()
                        : UnsupportedFile(h, m, props.relativePath)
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
                            ? withFind(
                                markdownScroller(h).children(
                                  // Relative links and images resolve from the file's folder, as apps/web.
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
                                      ...(props.cwd
                                        ? {
                                            cwd: props.cwd,
                                            baseDir: fileMarkdownBaseDir(
                                              props.cwd,
                                              props.relativePath,
                                            ),
                                          }
                                        : {}),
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
                                ),
                              )
                            : !(writable && !file.truncated)
                              ? // apps/web's WorkspaceSourcePreview: a file no one may edit shows in
                                // CodeView, with its own find and a Quote for a selection.
                                h.div
                                  .key(`readonly:${props.relativePath}`)
                                  .class("contents")
                                  .children(
                                    h.pre.class("sr-only").children(file.contents.slice(0, 20000)),
                                    h.div
                                      .attr("aria-label", m(msg("File contents")))
                                      .attr("aria-keyshortcuts", "Space Shift+Space")
                                      .class(
                                        "t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background outline-none",
                                      )
                                      .onMount(
                                        RenderReadOnlyFile({
                                          fileName: props.relativePath,
                                          contents: file.contents,
                                          theme: props.theme,
                                          wrap,
                                          revealLine: props.revealLine,
                                          positionKey: positionKeyOf(props),
                                          ...(model.clearTextSelection > 0
                                            ? { clearTextSelection: model.clearTextSelection }
                                            : {}),
                                        }).pipe(
                                          Mount.map((output) =>
                                            output._tag === "SelectedText"
                                              ? FilePreviewMessage.SelectedFileText({
                                                  start: output.start,
                                                  end: output.end,
                                                  placement: output.placement,
                                                })
                                              : FilePreviewMessage.ClearedFileText(),
                                          ),
                                        ),
                                      ),
                                    model.textSelection !== null &&
                                      props.commentable &&
                                      fileSelectionToolbar(
                                        h,
                                        m,
                                        model.textSelection.placement,
                                        false,
                                      ),
                                  )
                              : h.div
                                  .key(`src:${props.relativePath}`)
                                  .class(
                                    "t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background",
                                  )
                                  .children(
                                    h.pre.class("sr-only").children(file.contents.slice(0, 20000)),
                                    DiffsContainer(h)
                                      .class("block [&:not(:defined)>*]:hidden")
                                      .onMount(
                                        RenderEditableFile({
                                          fileName: props.relativePath,
                                          contents: model.base ?? file.contents,
                                          theme: props.theme,
                                          wrap: wrap,
                                          revealLine: props.revealLine,
                                          positionKey: positionKeyOf(props),
                                          commentable: props.commentable,
                                          slots: commentSlots,
                                          drafting:
                                            draft === null
                                              ? null
                                              : { start: draft.start, end: draft.end },
                                          editable: writable && !file.truncated,
                                          ...(model.clearTextSelection > 0
                                            ? { clearTextSelection: model.clearTextSelection }
                                            : {}),
                                        }).pipe(
                                          Mount.map((output) => {
                                            switch (output._tag) {
                                              case "Edited":
                                                return FilePreviewMessage.EditedFile({
                                                  contents: output.contents,
                                                  lines: output.lines,
                                                  edits: output.edits,
                                                });
                                              case "SelectedLines":
                                                return FilePreviewMessage.SelectedCommentLines({
                                                  start: output.start,
                                                  end: output.end,
                                                });
                                              case "SelectedText":
                                                return FilePreviewMessage.SelectedFileText({
                                                  start: output.start,
                                                  end: output.end,
                                                  placement: output.placement,
                                                });
                                              case "ClearedText":
                                                return FilePreviewMessage.ClearedFileText();
                                            }
                                          }),
                                        ),
                                      )
                                      .children(commentViews),
                                    model.textSelection !== null &&
                                      props.commentable &&
                                      draft === null &&
                                      fileSelectionToolbar(h, m, model.textSelection.placement),
                                  );

    return h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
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
        model.save.changedOnDisk && kind === "text"
          ? h.div
              .attr("role", "status")
              .class("flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs")
              .children(
                h.span
                  .class("min-w-48 flex-1 text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "The file changed on disk while you were editing. Saving replaces that change.",
                      ),
                    ),
                  ),
                Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: FilePreviewMessage.PressedSaveOverChange(),
                  disabled: !writable || model.save.overwriting,
                }).children(m(msg("Save"))),
                Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: FilePreviewMessage.PressedDropEdits(),
                  disabled: model.save.overwriting,
                }).children(m(msg("Load the file and drop my changes"))),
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
        undecoded?.truncated === true
          ? SurfaceNotice(
              h,
              m(msg("Preview limited to the first 1 MB. Save the file to read it in full.")),
            )
          : null,
        h.div.class("flex min-h-0 flex-1 overflow-hidden").children(
          h.div
            .attr(FILE_CONTENT_ATTRIBUTE, "")
            .class("flex min-w-0 flex-1 flex-col overflow-hidden")
            .on("keydown", findKey, { preventDefault: true })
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
                            preview: event.preview,
                          });
                        case "RequestedOpenPreview":
                          return FilePreviewMessage.RequestedOpenPreviewFromExplorer({
                            path: event.path,
                          });
                        case "RequestedMention":
                          return FilePreviewMessage.RequestedMentionFromExplorer({
                            path: event.path,
                          });
                        case "ChangedSelectedFiles":
                          return FilePreviewMessage.ChangedExplorerSelection({
                            paths: event.paths,
                          });
                        case "RefreshedFiles":
                          return FilePreviewMessage.RefreshedExplorerFiles();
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
      ReadUndecodedFileText.layer,
      LiveServerConfig.layer,
      LiveRemoteOpen.layer,
      GetRemoteCapableEditors.layer,
      GetFileWriteAccess.layer,
    ),
  ),
  Component.provide(Layer.mergeAll(CreateFileUrl.layer, CreateImageUrl.layer)),
  Component.provide(
    Layer.mergeAll(
      RecordFileEdit.layer,
      ResumeFileSave.layer,
      SaveOverFileChange.layer,
      DropFileEdits.layer,
    ).pipe(Layer.provideMerge(FileSaves.layer)),
  ),
  Component.provide(
    Layer.mergeAll(OpenFileInEditor.layer, OpenRemoteEditorUrl.layer, DownloadWorkspaceFile.layer),
  ),
);
