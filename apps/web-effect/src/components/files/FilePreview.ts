import { Command, Component, Mount, Query, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { DEFAULT_CLIENT_SETTINGS, EDITORS, EditorId, ThreadId } from "@t3tools/contracts";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { binaryPreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { RenderPierreFile, type PierreLineRange } from "../../lib/pierreDiff.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { storedJson } from "../../lib/storage.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Box, ChevronDown, Code2, Copy, Eye, FolderTree, TextWrap } from "lucide";

import {
  Alert,
  AlertDescription,
  Button,
  Empty,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Spinner,
  Textarea,
} from "../../ui/index.ts";
import { msg, part, plural } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { cachedThenFresh } from "../panel/diffQueries.ts";
import * as FileQueries from "./fileQueries.ts";
import { Icons } from "../Icons.ts";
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
import { isMarkdownPath, OpenFileInEditor } from "./fileActions.ts";
import {
  DelimitedTable,
  FontSpecimen,
  isFontPath,
  NotebookView,
  parseNotebook,
  renderedKindOf,
  renderedToggleLabel as renderedToggleLabelOf,
} from "./richPreview.ts";
import { SurfaceLoading } from "./previewShared.ts";

export const FilePreviewProps = Schema.Struct({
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
});
export type FilePreviewProps = typeof FilePreviewProps.Type;

const CommentDraft = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
  text: Schema.String,
});

const Editing = Schema.Struct({
  draft: Schema.String,
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const FilePreviewModel = Schema.Struct({
  file: Schema.NullOr(FilesApi.WorkspaceFileContents),
  /** Signed URL for an image, video, audio or PDF preview. */
  mediaUrl: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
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
  editing: Schema.NullOr(Editing),
  /** apps/web's preferred editor, picked from the editors the server can open files with. */
  editor: EditorId,
  editors: Schema.Array(EditorId),
  editorMenuOpen: Schema.Boolean,
  tooltip: OpenTooltip,
  explorerWidth: Schema.Number,
});
export type FilePreviewModel = typeof FilePreviewModel.Type;

export const FilePreviewMessage = UiSchema.TaggedEnum({
  SucceededReadFile: { file: FilesApi.WorkspaceFileContents },
  FailedReadFile: { message: Schema.String },
  SucceededCreateFileUrl: { url: Schema.String },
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
  PressedToggleExplorer: {},
  OpenedEditorMenu: {},
  DismissedEditorMenu: {},
  PickedEditor: { value: Schema.String },
  ChangedAvailableEditors: { editors: Schema.Array(EditorId) },
  RequestedOpenFileFromExplorer: { path: Schema.String },
  RequestedMentionFromExplorer: { path: Schema.String },
  RequestedOpenFileFromBreadcrumbs: { path: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  ResizedExplorer: { width: Schema.Number },
  PressedCommentGutter: { start: Schema.Number, end: Schema.Number },
  UpdatedComment: { text: Schema.String },
  PressedCancelComment: {},
  SubmittedComment: {},
  PressedEdit: {},
  UpdatedDraft: { value: Schema.String },
  PressedSave: {},
  PressedDiscard: {},
  SucceededWriteFile: { contents: Schema.String },
  FailedWriteFile: { message: Schema.String },
});
export type FilePreviewMessage = typeof FilePreviewMessage.Type;

export const FilePreviewEvents = UiSchema.TaggedEnum({
  RequestedToggleExplorer: {},
  RequestedOpenFile: { path: Schema.String },
  /** "Add to prompt" from the explorer; dragging a row carries the same mention. */
  RequestedMention: { path: Schema.String },
  SubmittedReviewComment: { text: Schema.String },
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

// Notebooks keep the text preview's rendered notebook view rather than apps/web's worker one.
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

class ReadFile extends Command.Service<ReadFile>()("t3/files/ReadFile", {
  args: { cwd: Schema.String, relativePath: Schema.String },
  success: FilePreviewMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<FileQueries.FileQueries | Query.Cache>();
      return (args) =>
        cachedThenFresh(
          FileQueries.ReadFileQuery.peek(args),
          FileQueries.ReadFileQuery.get(args),
        ).pipe(
          Stream.map((file) => FilePreviewMessage.SucceededReadFile({ file })),
          Stream.catch((error) =>
            Stream.succeed(
              FilePreviewMessage.FailedReadFile({ message: FilesApi.filesErrorText(error) }),
            ),
          ),
          Stream.provideContext(context),
        );
    }),
  );
}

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
              FilePreviewMessage.FailedReadFile({ message: FilesApi.filesErrorText(error) }),
          }),
        );
    }),
  );
}

class WriteFile extends Command.Service<WriteFile>()("t3/files/WriteFile", {
  args: { cwd: Schema.String, relativePath: Schema.String, contents: Schema.String },
  success: FilePreviewMessage,
  mode: "queue",
  invalidates: ({ cwd, relativePath }) => [FileQueries.ReadFileQuery.entry({ cwd, relativePath })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return (input) =>
        files.writeFile(input).pipe(
          Effect.match({
            onSuccess: () => FilePreviewMessage.SucceededWriteFile({ contents: input.contents }),
            onFailure: (error) =>
              FilePreviewMessage.FailedWriteFile({ message: FilesApi.filesErrorText(error) }),
          }),
        );
    }),
  );
}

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
// apps/web shows a Markdown file's source until the user picks the rendered view, for every file.
const storedRenderMarkdown = storedJson("t3code.renderMarkdown", Schema.Boolean);

// apps/web's FileExplorerPane sizes, and its width shared by every file tab.
const storedExplorerWidth = storedJson("t3code.fileExplorerWidth", Schema.Number);
const EXPLORER_DEFAULT_WIDTH = 256;
const EXPLORER_MIN_WIDTH = 160;
const EXPLORER_MAX_WIDTH = 560;
const FILE_CONTENT_MIN_WIDTH = 256;

/** The remembered editor while the server can open files with it, else the server's first. */
const preferredEditor = (model: Pick<FilePreviewModel, "editor" | "editors">): EditorId =>
  model.editors.length === 0 || model.editors.includes(model.editor)
    ? model.editor
    : (model.editors[0] ?? model.editor);

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

const openInEditor = (props: FilePreviewProps, editor: EditorId) =>
  OpenFileInEditor.make({
    cwd: props.cwd,
    relativePath: props.relativePath,
    editor,
    line: props.revealLine,
    reveal: false,
  }).pipe(
    Command.match({
      onSuccess: () => FilePreviewMessage.SucceededOpenInEditor(),
      onFailure: (error) =>
        FilePreviewMessage.FailedOpenInEditor({ message: FilesApi.filesErrorText(error) }),
    }),
  );

const loadCommand = (props: FilePreviewProps) =>
  previewKindOf(props.relativePath) === "text"
    ? ReadFile.make({ cwd: props.cwd, relativePath: props.relativePath })
    : CreateFileUrl.make({
        threadId: props.threadId ?? null,
        cwd: props.cwd,
        relativePath: props.relativePath,
      });

const wrapOf = (model: Pick<FilePreviewModel, "wordWrap" | "wrapOverride">) =>
  model.wrapOverride ?? model.wordWrap;

export const FilePreviewNoDeps = Html.component({
  name: "FilePreview",
  props: FilePreviewProps,
  model: FilePreviewModel,
  message: FilePreviewMessage,
  events: FilePreviewEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      file: null,
      mediaUrl: null,
      loading: true,
      error: null,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      showSource: isMarkdownPath($.props.relativePath)
        ? !storedRenderMarkdown.readOr(false)
        : renderedKindOf($.props.relativePath, false) === null,
      findOpen: false,
      findQuery: "",
      activeMatch: 0,
      copied: false,
      notice: null,
      commentDraft: null,
      editing: null,
      editor: storedEditor.readOr($.props.editor),
      editors: [],
      editorMenuOpen: false,
      tooltip: null,
      explorerWidth: storedExplorerWidth.readOr(EXPLORER_DEFAULT_WIDTH),
    }).run(loadCommand($.props)),
  update: {
    SucceededReadFile: ($, { file }) => {
      const next = $.evolve({ file, loading: false, error: null });
      return isLargeText($.props.relativePath, file) && $.model.mediaUrl === null
        ? next.run(
            CreateFileUrl.make({
              threadId: $.props.threadId ?? null,
              cwd: $.props.cwd,
              relativePath: $.props.relativePath,
              download: true,
            }),
          )
        : next;
    },
    SucceededCreateFileUrl: ($, { url }) =>
      $.evolve({ mediaUrl: url, loading: false, error: null }),
    FailedReadFile: ($, { message }) => $.evolve({ loading: false, error: message }),
    PressedRetry: ($) =>
      $.evolve({ loading: true, error: null, mediaUrl: null }).run(loadCommand($.props)),
    ToggledWrap: ($) => $.evolve({ wrapOverride: !wrapOf($.model) }),
    ChangedWordWrap: ($, { wordWrap }) => $.evolve({ wordWrap }),
    ToggledSource: ($) =>
      isMarkdownPath($.props.relativePath)
        ? $.evolve({ showSource: !$.model.showSource }).run(
            storedRenderMarkdown.save($.model.showSource),
          )
        : $.evolve({ showSource: !$.model.showSource }),
    PressedFindShortcut: ($) =>
      $.model.editing !== null
        ? $
        : $.evolve({ findOpen: true, showSource: true }).run(
            HtmlCommand.focus(FindInput, () => FilePreviewMessage.FocusedFindInput()),
          ),
    FocusedFindInput: ($) => $.model,
    PressedCloseFind: ($) => $.evolve({ findOpen: false, findQuery: "", activeMatch: 0 }),
    UpdatedFindQuery: ($, { value }) => $.evolve({ findQuery: value, activeMatch: 0 }),
    PressedFindKey: ($, { key, shift }) => {
      if (key === "Escape") return $.evolve({ findOpen: false, findQuery: "", activeMatch: 0 });
      if (key !== "Enter") return $;
      const total = countMatches($.model.file?.contents ?? "", $.model.findQuery);
      if (total === 0) return $;
      return $.evolve({
        activeMatch: (index) => (shift ? (index - 1 + total) % total : (index + 1) % total),
      });
    },
    PressedNextMatch: ($) => {
      const total = countMatches($.model.file?.contents ?? "", $.model.findQuery);
      return total === 0 ? $ : $.evolve({ activeMatch: (index) => (index + 1) % total });
    },
    PressedPreviousMatch: ($) => {
      const total = countMatches($.model.file?.contents ?? "", $.model.findQuery);
      return total === 0 ? $ : $.evolve({ activeMatch: (index) => (index - 1 + total) % total });
    },
    PressedCopyContents: ($) =>
      $.model.file === null
        ? $
        : $.evolve({ copied: true }).run(CopyText.make({ text: $.model.file.contents })),
    PressedOpenInEditor: ($) =>
      $.evolve({ notice: null }).run(openInEditor($.props, preferredEditor($.model))),
    OpenedEditorMenu: ($) => $.evolve({ editorMenuOpen: true }),
    DismissedEditorMenu: ($) => $.evolve({ editorMenuOpen: false }),
    PickedEditor: ($, { value }) => {
      const editor = $.model.editors.find((id) => id === value);
      return editor === undefined
        ? $.evolve({ editorMenuOpen: false })
        : $.evolve({ editor, editorMenuOpen: false, notice: null }).run(
            storedEditor.save(editor),
            openInEditor($.props, editor),
          );
    },
    ChangedAvailableEditors: ($, { editors }) => $.evolve({ editors }),
    RequestedOpenFileFromExplorer: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedOpenFile({ path })),
    RequestedOpenFileFromBreadcrumbs: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedOpenFile({ path })),
    RequestedMentionFromExplorer: ($, { path }) =>
      $.emit(FilePreviewEvents.RequestedMention({ path })),
    ResizedExplorer: ($, { width }) =>
      $.evolve({ explorerWidth: width }).run(storedExplorerWidth.save(width)),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    SucceededOpenInEditor: ($) => $.evolve({ notice: null }),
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
      if (draft === null || draft.text.trim().length === 0) return $;
      const lines = draft.start === draft.end ? `L${draft.start}` : `L${draft.start}-L${draft.end}`;
      return $.evolve({ commentDraft: null }).emit(
        FilePreviewEvents.SubmittedReviewComment({
          text: `${$.props.relativePath}:${lines}\n${draft.text.trim()}`,
        }),
      );
    },
    PressedEdit: ($) =>
      $.model.file === null || $.model.file.binary || $.model.file.truncated
        ? $
        : $.evolve({
            editing: { draft: $.model.file.contents, saving: false, error: null },
            findOpen: false,
            showSource: true,
            notice: null,
          }),
    UpdatedDraft: ($, { value }) =>
      $.evolve({
        editing: (editing) => (editing === null ? null : { ...editing, draft: value }),
      }),
    PressedSave: ($) => {
      const editing = $.model.editing;
      if (editing === null || editing.saving) return $;
      return $.evolve({ editing: { ...editing, saving: true, error: null } }).run(
        WriteFile.make({
          cwd: $.props.cwd,
          relativePath: $.props.relativePath,
          contents: editing.draft,
        }),
      );
    },
    PressedDiscard: ($) => $.evolve({ editing: null }),
    SucceededWriteFile: ($, { contents }) =>
      $.evolve({
        editing: null,
        notice: { text: messagesFor($.reads.i18n.locale)(msg("Saved")), tone: "success" },
        file: (file) => (file === null ? null : { ...file, contents, byteLength: contents.length }),
      }),
    FailedWriteFile: ($, { message }) =>
      $.evolve({
        editing: (editing) =>
          editing === null ? null : { ...editing, saving: false, error: message },
      }),
  },
  subscriptions: () => [
    Subscription.make(
      "editors",
      Stream.unwrap(
        Effect.map(ServerConfig.ServerConfig, (server) =>
          server.config.pipe(
            ServerConfig.selectConfig(["availableEditors"], (config) => ({
              editors: config.availableEditors.filter((id) => id !== "file-manager"),
            })),
            Stream.map(({ editors }) => FilePreviewMessage.ChangedAvailableEditors({ editors })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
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
    const file = model.file;
    const kind = previewKindOf(props.relativePath);
    const markdown = isMarkdownPath(props.relativePath);
    const rendered = renderedKindOf(props.relativePath, markdown);
    const total = file ? countMatches(file.contents, model.findQuery) : 0;
    const editing = model.editing;
    const dirty = editing !== null && editing.draft !== file?.contents;
    const textReady = file !== null && !file.binary;
    const largeText = isLargeText(props.relativePath, file);
    const notebook =
      rendered === "notebook" && textReady && !model.showSource
        ? parseNotebook(file.contents)
        : null;
    const tips: Tips<FilePreviewMessage> = {
      openId: model.tooltip,
      onOpen: (id) => FilePreviewMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => FilePreviewMessage.RequestedCloseTooltip({ id }),
    };
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    // apps/web's OpenInPicker, compact: the preferred editor's button joined to a menu of editors.
    const editor = preferredEditor(model);
    const openFileLabel = m(msg("Open file in preferred editor"));
    const editorPicker = Menu.Root(h, {
      key: "editor",
      props: {
        open: model.editorMenuOpen,
        items: model.editors.map((id) => ({ value: id, label: editorLabel(id) })),
        side: "bottom",
        align: "end",
      },
      onEmit: Menu.events(h, {
        onOpen: () => FilePreviewMessage.OpenedEditorMenu(),
        onClose: () => FilePreviewMessage.DismissedEditorMenu(),
        onPick: (value) => FilePreviewMessage.PickedEditor({ value }),
      }),
      view: (menu) =>
        h.div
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
                  disabled: model.editors.length === 0,
                  element: tooltip.trigger(h.button),
                })
                  .attr("aria-label", openFileLabel)
                  .class("rounded-e-none border-e-0 before:rounded-e-none")
                  .children(icon(Box), h.span.class("sr-only").children(editorLabel(editor))),
            }),
            h.div.attr("aria-hidden", "true").class("w-px self-stretch bg-input"),
            WithTooltip(h, tips, {
              id: "choose-editor",
              label: m(msg("Choose editor")),
              trigger: (tooltip) =>
                Button(h, {
                  variant: "outline",
                  size: "icon-xs",
                  element: tooltip.trigger(menu.trigger({ element: h.button })),
                })
                  .attr("aria-label", m(msg("Choose editor")))
                  .class("rounded-s-none border-s-0 before:rounded-s-none")
                  .children(LucideIcon(h, ChevronDown, { size: 16 }).attr("class", "size-4")),
            }),
            Menu.Popup(h, menu).children(
              model.editors.map((id) =>
                Menu.Item(h, menu, { value: id }).key(id).children(editorLabel(id)),
              ),
            ),
          ),
    });

    const renderedToggleLabel =
      rendered === null ? "" : renderedToggleLabelOf(m, rendered, !model.showSource);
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
                  cwd: props.cwd,
                  projectName: props.projectName,
                  relativePath: props.relativePath,
                },
                onEmit: (event) =>
                  FilePreviewMessage.RequestedOpenFileFromBreadcrumbs({ path: event.path }),
              }),
              dirty
                ? h.span
                    .class("ml-1 shrink-0 text-warning")
                    .attr("aria-label", m(msg("Unsaved changes")))
                    .children("●")
                : null,
            ),
          ),
        editing !== null
          ? h.div.class("flex shrink-0 items-center gap-1").children(
              Button(h, {
                variant: "ghost",
                size: "xs",
                onPress: FilePreviewMessage.PressedDiscard(),
              }).children(dirty ? m(msg("Discard changes")) : m(msg("Cancel"))),
              Button(h, {
                size: "xs",
                onPress: FilePreviewMessage.PressedSave(),
                disabled: editing.saving || !dirty,
              })
                .attr("aria-label", m(msg("Save file")))
                .children(editing.saving ? Spinner(h, { size: 11 }) : null, m(msg("Save"))),
            )
          : null,
        editorPicker,
        rendered !== null && textReady && editing === null && !(largeText && rendered !== "table")
          ? IconToggle(h, tips, {
              id: "rendered",
              label: renderedToggleLabel,
              pressed: !model.showSource,
              onToggle: FilePreviewMessage.ToggledSource(),
              children: model.showSource ? icon(Eye) : icon(Code2),
            })
          : null,
        textReady && editing === null && !file.truncated
          ? IconButton(h, tips, {
              id: "edit",
              label: m(msg("Edit file")),
              onPress: FilePreviewMessage.PressedEdit(),
              children: Icons.pencil(h, 13),
            })
          : null,
        kind === "text" && (rendered === null || model.showSource)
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
        IconToggle(h, tips, {
          id: "explorer",
          label: props.explorerOpen ? m(msg("Hide file explorer")) : m(msg("Show file explorer")),
          pressed: props.explorerOpen,
          onToggle: FilePreviewMessage.PressedToggleExplorer(),
          children: icon(FolderTree),
        }),
      );
    const findBar =
      model.findOpen && editing === null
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
          return h.div
            .class(
              "flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-4 bg-checkerboard",
            )
            .children(
              h.img
                .attr("src", url)
                .attr("alt", props.relativePath)
                .class("max-h-full max-w-full object-contain"),
            );
        case "font":
          return FontSpecimen(h, m, url);
        case "video":
          return h.div
            .class("flex min-h-0 flex-1 items-center justify-center bg-background p-4")
            .children(
              h.video
                .attr("src", url)
                .attr("controls", "")
                .attr("aria-label", props.relativePath)
                .class("max-h-full max-w-full"),
            );
        case "audio":
          return h.div
            .class("flex min-h-0 flex-1 items-center justify-center bg-background p-4")
            .children(
              h.audio
                .attr("src", url)
                .attr("controls", "")
                .attr("aria-label", props.relativePath)
                .class("w-full max-w-md"),
            );
        case "pdf":
          return h.iframe
            .attr("src", url)
            .attr("title", props.relativePath)
            .class("min-h-0 flex-1 border-0 bg-background");
      }
    };
    // A truncated text file is never editable, so its full view replaces the source view.
    const media =
      model.mediaUrl === null
        ? null
        : largeText && file !== null
          ? LargeTextPreview(h, {
              fallback: () => SurfaceLoading(h, m),
              key: `large:${model.mediaUrl}:${rendered === "table" && !model.showSource}`,
              props: {
                url: model.mediaUrl,
                name: props.relativePath,
                preview: file.contents,
                sizeBytes: file.byteLength,
                theme: props.theme,
                wrap,
                delimiter:
                  rendered === "table" && !model.showSource
                    ? filePreviewDelimiter({ name: props.relativePath })
                    : null,
              },
            })
          : mediaOf(model.mediaUrl);

    const body =
      model.error !== null
        ? Empty(h, {
            size: "compact",
            title: m(msg("Could not read file")),
            description: model.error,
            children: [
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: FilePreviewMessage.PressedRetry(),
              }).children(m(msg("Try again."))),
            ],
          })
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
              ? Empty(h, {
                  size: "compact",
                  title: m(msg("Binary file")),
                  description: m(msg("The file is binary and cannot be displayed as text.")),
                })
              : editing !== null
                ? h.textarea
                    .attr("aria-label", m(msg("File contents")))
                    .attr("spellcheck", "false")
                    .class(
                      "min-h-0 flex-1 resize-none bg-background p-3 font-mono text-[12px] leading-[18px] text-foreground outline-none",
                      wrap ? "whitespace-pre-wrap" : "whitespace-pre",
                    )
                    .value(editing.draft)
                    .on("input", ({ value }) => FilePreviewMessage.UpdatedDraft({ value }))
                : rendered === "table" && !model.showSource
                  ? DelimitedTable(h, m, props.relativePath, file.contents)
                  : rendered === "notebook" && !model.showSource && notebook !== null
                    ? NotebookView(h, m, notebook)
                    : markdown && !model.showSource
                      ? h.div
                          .key(`md:${props.theme}`)
                          .class(
                            "t3-markdown min-h-0 flex-1 overflow-y-auto px-6 py-5 text-sm leading-relaxed text-foreground",
                          )
                          .onMount(
                            MountWordsMarkdown({ markdown: file.contents, theme: props.theme }),
                          )
                      : h.div
                          .attr("aria-label", m(msg("File contents")))
                          .key(`src:${props.relativePath}`)
                          .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background")
                          .children(
                            h.pre.class("sr-only").children(file.contents.slice(0, 20000)),
                            h.div.onMount(
                              RenderPierreFile({
                                fileName: props.relativePath,
                                contents: file.contents,
                                theme: props.theme,
                                wrap: wrap,
                                query: model.findOpen ? model.findQuery : "",
                                activeMatch: model.activeMatch,
                                revealLine: props.revealLine,
                                commentable: props.commentable,
                              }).pipe(
                                Mount.map((range: PierreLineRange) =>
                                  FilePreviewMessage.PressedCommentGutter({
                                    start: range.start,
                                    end: range.end,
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
          if (lower === "s" && editing !== null) return FilePreviewMessage.PressedSave();
          if (lower === "f" && textReady && !largeText && editing === null) {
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
        editing?.error
          ? Alert(h, { variant: "error" })
              .class("m-2")
              .children(
                AlertDescription(h).children(`${m(msg("Could not save file"))}. ${editing.error}`),
              )
          : null,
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
            .class("flex min-w-0 flex-1 flex-col overflow-hidden")
            .children(findBar, commentForm, body),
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
                      cwd: props.cwd,
                      projectName: props.projectName,
                      selectedPath: props.relativePath,
                      editor: preferredEditor(model),
                    },
                    onEmit: (event) =>
                      event._tag === "RequestedOpenFile"
                        ? FilePreviewMessage.RequestedOpenFileFromExplorer({ path: event.path })
                        : FilePreviewMessage.RequestedMentionFromExplorer({ path: event.path }),
                  }),
                )
            : null,
        ),
      );
  },
});

export const FilePreview = FilePreviewNoDeps.pipe(
  Component.provide(ReadFile.layer.pipe(Layer.provide(FileQueries.layer))),
  Component.provide(CreateFileUrl.layer),
  Component.provide(WriteFile.layer),
  Component.provide(OpenFileInEditor.layer),
);
