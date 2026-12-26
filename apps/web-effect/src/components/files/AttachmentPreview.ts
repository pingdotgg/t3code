import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MarkedText, resolveMarkedText } from "@t3tools/client-runtime/errors";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { filePreviewKind, isFilePreviewDecodeError } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  MessageSquarePlus,
  Table2,
  TextWrap,
  Trash2,
  X,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { keybindingsOf, resolveShortcutCommand } from "../../lib/keybindings.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { LucideIcon, type LucideIconNode, Toast } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  closedTooltip,
  IconButton,
  IconToggle,
  OpenTooltip,
  SUBHEADER_CLASS,
} from "../panel/chrome.ts";
import type { Tips } from "../panel/chrome.ts";
import { AttachmentTarget } from "../panel/panelRequest.ts";
import { PreviewComposerInbox } from "../preview/PreviewComposerInbox.ts";
import { browserCanPlayAudio } from "./audioPlayback.ts";
import { SurfaceFailure, SurfaceLoading, SurfaceNotice } from "./previewShared.ts";
import { decodeErrorText, PreviewText, readPreviewText } from "./previewText.ts";
import { NotebookPreview } from "./NotebookPreview.ts";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind.ts";
import { reconnected } from "./fileAccess.ts";
import { FontPreview, PdfPage, usesBrowserPdfViewer } from "./richPreview.ts";
import { LiveClientHostEnvironment } from "./remoteOpen.ts";
import { focusedClipboard } from "../../lib/ownerWindow.ts";
import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";

// apps/web's AttachmentFilePreview: a sent file in the right panel, read through its asset URL.

const BinaryPreview = Component.lazy("AttachmentBinaryPreview", () =>
  import("./BinaryPreview.ts").then((module) => module.BinaryPreview),
);
const OpenXmlPreview = Component.lazy("AttachmentOpenXmlPreview", () =>
  import("./OpenXmlPreview.ts").then((module) => module.OpenXmlPreview),
);
const OfficePreview = Component.lazy("AttachmentOfficePreview", () =>
  import("./OfficePreview.ts").then((module) => module.OfficePreview),
);
const PdfPreview = Component.lazy("AttachmentPdfPreview", () =>
  import("./PdfPreview.ts").then((module) => module.PdfPreview),
);
const LargeTextPreview = Component.lazy("AttachmentLargeTextPreview", () =>
  import("./LargeTextPreview.ts").then((module) => module.LargeTextPreview),
);

export const AttachmentPreviewProps = Schema.Struct({
  attachment: AttachmentTarget,
  /** The environment the file was sent to; on this machine its files have no download limit. */
  environmentId: Schema.optional(EnvironmentId),
  theme: Schema.Literals(["dark", "light"]),
  /** apps/web's `file`: a draft file not uploaded yet, read through this object URL. */
  localUrl: Schema.optional(Schema.String),
  /** Where the file comes from, in place of "Attachment", such as the unsent message. */
  origin: Schema.optional(Schema.String),
  /** Offers Remove from draft, which emits `RequestedRemove`. */
  removable: Schema.optional(Schema.Boolean),
  /** Offers Close, which emits `RequestedClose`. */
  closable: Schema.optional(Schema.Boolean),
  /**
   * apps/web's onAttachFile: the thread whose draft Add to chat stages the file in, offered while
   * a composer for it takes previewed files.
   */
  attachTo: Schema.optional(ThreadId),
});
export type AttachmentPreviewProps = typeof AttachmentPreviewProps.Type;

const TextContent = PreviewText;

export const AttachmentPreviewModel = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  /** Why the URL or the text could not be read. */
  error: Schema.NullOr(MarkedText),
  /** The first 1 MB of a text file. */
  content: Schema.NullOr(TextContent),
  /** Why a file read for text has none to show: binary bytes or an unknown encoding. */
  unsupported: Schema.NullOr(MarkedText),
  rendered: Schema.Boolean,
  wordWrap: Schema.Boolean,
  wrapOverride: Schema.NullOr(Schema.Boolean),
  copied: Schema.Boolean,
  saving: Schema.Boolean,
  /** A composer for `attachTo` takes previewed files. */
  attachable: Schema.Boolean,
  attaching: Schema.Boolean,
  /** Sessions established since the page or PDF frame opened; each loads the frame again. */
  reconnects: Schema.Number,
  tooltip: OpenTooltip,
  /** Bumped by each Cmd/Ctrl+F the rendered Markdown takes, which opens its find. */
  findRequest: Schema.Number,
});
export type AttachmentPreviewModel = typeof AttachmentPreviewModel.Type;

export const AttachmentPreviewMessage = UiSchema.TaggedEnum({
  MintedUrl: { url: Schema.String },
  LoadedText: { content: TextContent },
  Failed: { error: MarkedText },
  FoundNoText: { reason: MarkedText },
  PressedRetry: {},
  ToggledRendered: {},
  ToggledWrap: {},
  ChangedWordWrap: { wordWrap: Schema.Boolean },
  PressedCopy: {},
  SucceededCopy: {},
  FailedCopy: { message: Schema.String },
  PressedSave: {},
  FinishedSave: { error: Schema.NullOr(MarkedText) },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  Reconnected: {},
  PressedRemove: {},
  PressedClose: {},
  ChangedAttachable: { attachable: Schema.Boolean },
  PressedAddToChat: {},
  FinishedAddToChat: {},
  PressedFindShortcut: {},
});
export type AttachmentPreviewMessage = typeof AttachmentPreviewMessage.Type;

export const AttachmentPreviewEvents = UiSchema.TaggedEnum({
  RequestedRemove: {},
  RequestedClose: {},
});
export type AttachmentPreviewEvents = typeof AttachmentPreviewEvents.Type;

export const CopyAttachmentText = Command.make(
  "CopyAttachmentText",
  { args: { text: Schema.String }, mode: "switch" },
  ({ text }) =>
    Effect.tryPromise({
      try: () => focusedClipboard().writeText(text),
      catch: (cause) => (cause instanceof Error ? cause.message : ""),
    }).pipe(
      Effect.match({
        onSuccess: () => AttachmentPreviewMessage.SucceededCopy(),
        onFailure: (message) => AttachmentPreviewMessage.FailedCopy({ message }),
      }),
    ),
);

type RenderedMode = "markdown" | "mermaid" | "html" | "table" | "notebook";

const kindOf = (attachment: AttachmentTarget) => filePreviewKind(attachment);

const renderedModeOf = (attachment: AttachmentTarget): RenderedMode | null => {
  const kind = kindOf(attachment);
  if (kind === "markdown" || kind === "mermaid" || kind === "html") return kind;
  // Notebooks keep the text preview's rendered notebook view, as workspace files do here.
  if (kind === "ipynb") return "notebook";
  return filePreviewDelimiter(attachment) === null ? null : "table";
};

const needsText = (attachment: AttachmentTarget, rendered: boolean) => {
  const kind = kindOf(attachment);
  return (
    kind === "text" ||
    kind === "markdown" ||
    kind === "mermaid" ||
    kind === "ipynb" ||
    (kind === "html" && !rendered)
  );
};

const renderedToggleLabel = (mode: RenderedMode, rendered: boolean, m: M) => {
  switch (mode) {
    case "mermaid":
      return rendered ? m(msg("Show Mermaid source")) : m(msg("Show rendered diagram"));
    case "markdown":
      return rendered ? m(msg("Show markdown source")) : m(msg("Show rendered markdown"));
    case "table":
      return rendered ? m(msg("Show source")) : m(msg("Show table"));
    case "notebook":
      return rendered ? m(msg("Show source")) : m(msg("Show rendered notebook"));
    case "html":
      return rendered ? m(msg("Show HTML source")) : m(msg("Show rendered page"));
  }
};

const assetUrl = (
  api: ThreadApi.ThreadApi["Service"],
  attachment: AttachmentTarget,
  disposition: "inline" | "attachment",
) =>
  api.assetUrl({
    _tag: "attachment",
    attachmentId: attachment.attachmentId,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition,
  });

const unavailable: MarkedText = [msg("The attachment is unavailable.")];

class MintAttachmentUrl extends Command.Service<MintAttachmentUrl>()("t3/files/MintAttachmentUrl", {
  args: { attachment: AttachmentTarget },
  success: AttachmentPreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ attachment }) =>
        assetUrl(api, attachment, "inline").pipe(
          Effect.match({
            onSuccess: (url) => AttachmentPreviewMessage.MintedUrl({ url }),
            onFailure: () => AttachmentPreviewMessage.Failed({ error: unavailable }),
          }),
        );
    }),
  );
}

/** apps/web's text read: the first 1 MB, even when the host ignores the range. */
export class ReadAttachmentText extends Command.Service<ReadAttachmentText>()(
  "t3/files/ReadAttachmentText",
  {
    args: { url: Schema.String, sizeBytes: Schema.Number },
    success: AttachmentPreviewMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      HttpClient.HttpClient,
      (client) =>
        ({ url, sizeBytes }: { readonly url: string; readonly sizeBytes: number }) =>
          readPreviewText(url, sizeBytes).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.match({
              onSuccess: (content) => AttachmentPreviewMessage.LoadedText({ content }),
              onFailure: (error) =>
                isFilePreviewDecodeError(error)
                  ? AttachmentPreviewMessage.FoundNoText({ reason: decodeErrorText(error) })
                  : AttachmentPreviewMessage.Failed({ error }),
            }),
          ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** apps/web's readFile: the file's bytes, from its object URL or a freshly minted download URL. */
const readAttachmentBytes = (
  api: ThreadApi.ThreadApi["Service"],
  client: HttpClient.HttpClient,
  attachment: AttachmentTarget,
  localUrl: string | undefined,
) =>
  (localUrl === undefined
    ? assetUrl(api, attachment, "attachment")
    : Effect.succeed(localUrl)
  ).pipe(
    Effect.mapError((): MarkedText => [msg("Reconnect to the environment and try again.")]),
    Effect.flatMap((url) =>
      client.get(url).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.mapError((): MarkedText => [msg("The file could not be loaded. Try again.")]),
      ),
    ),
  );

/** apps/web's Add to chat: the sent file, staged in `threadId`'s draft under its own name and type. */
export class AttachAttachmentFile extends Command.Service<AttachAttachmentFile>()(
  "t3/files/AttachAttachmentFile",
  {
    args: { threadId: ThreadId, attachment: AttachmentTarget },
    success: AttachmentPreviewMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const client = yield* HttpClient.HttpClient;
      return ({ threadId, attachment }) =>
        Effect.gen(function* () {
          const inbox = yield* PreviewComposerInbox;
          yield* inbox.attachPreviewFile(
            threadId,
            readAttachmentBytes(api, client, attachment, undefined).pipe(
              Effect.map(
                (bytes) => new File([bytes], attachment.name, { type: attachment.mimeType }),
              ),
            ),
          );
          return AttachmentPreviewMessage.FinishedAddToChat();
        });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** apps/web's Save file: downloads through a Blob, so desktop's app scheme never navigates away. */
class SaveAttachment extends Command.Service<SaveAttachment>()("t3/files/SaveAttachment", {
  args: { attachment: AttachmentTarget, localUrl: Schema.optional(Schema.String) },
  success: AttachmentPreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const client = yield* HttpClient.HttpClient;
      return ({ attachment, localUrl }) =>
        readAttachmentBytes(api, client, attachment, localUrl).pipe(
          Effect.flatMap((bytes) => {
            const downloadUrl = URL.createObjectURL(
              new Blob([bytes], { type: attachment.mimeType }),
            );
            const anchor = document.createElement("a");
            anchor.href = downloadUrl;
            anchor.download = attachment.name;
            anchor.click();
            // Revoked later: the browser reads the Blob after the click returns.
            return Effect.sleep("30 seconds").pipe(
              Effect.andThen(Effect.sync(() => URL.revokeObjectURL(downloadUrl))),
              Effect.forkDetach,
            );
          }),
          Effect.match({
            onSuccess: () => AttachmentPreviewMessage.FinishedSave({ error: null }),
            onFailure: (error) => AttachmentPreviewMessage.FinishedSave({ error }),
          }),
        );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** A draft file is read from its object URL; a sent one waits for its minted URL first. */
const loadCommands = (props: AttachmentPreviewProps, rendered: boolean) =>
  props.localUrl === undefined
    ? [MintAttachmentUrl.make({ attachment: props.attachment })]
    : needsText(props.attachment, rendered)
      ? [ReadAttachmentText.make({ url: props.localUrl, sizeBytes: props.attachment.sizeBytes })]
      : [];

const wrapOf = (model: Pick<AttachmentPreviewModel, "wordWrap" | "wrapOverride">) =>
  model.wrapOverride ?? model.wordWrap;

export const AttachmentPreviewNoDeps = Html.component({
  name: "AttachmentPreview",
  props: AttachmentPreviewProps,
  model: AttachmentPreviewModel,
  message: AttachmentPreviewMessage,
  events: AttachmentPreviewEvents,
  reads: { i18n: I18n },
  queries: {
    clientHost: {
      query: LiveClientHostEnvironment,
      args: ({ props }) =>
        props.environmentId === undefined ? undefined : { environmentId: props.environmentId },
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === undefined ? undefined : { environmentId: props.environmentId },
    },
  },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      url: $.props.localUrl ?? null,
      error: null,
      content: null,
      unsupported: null,
      rendered: true,
      wordWrap: DEFAULT_CLIENT_SETTINGS.wordWrap,
      wrapOverride: null,
      copied: false,
      saving: false,
      attachable: false,
      attaching: false,
      reconnects: 0,
      tooltip: null,
      findRequest: 0,
    }).run(...loadCommands($.props, true)),
  update: {
    MintedUrl: ($, { url }) => {
      const step = $.evolve({ url, error: null });
      return needsText($.props.attachment, $.model.rendered) &&
        $.model.content === null &&
        $.model.unsupported === null
        ? step.run(ReadAttachmentText.make({ url, sizeBytes: $.props.attachment.sizeBytes }))
        : step;
    },
    LoadedText: ($, { content }) => $.evolve({ content }),
    Failed: ($, { error }) => $.evolve({ error }),
    FoundNoText: ($, { reason }) => $.evolve({ unsupported: reason }),
    PressedRetry: ($) =>
      $.evolve({
        url: $.props.localUrl ?? null,
        error: null,
        content: null,
        unsupported: null,
      }).run(...loadCommands($.props, $.model.rendered)),
    // An HTML page's source loads the first time it is asked for.
    ToggledRendered: ($) => {
      const rendered = !$.model.rendered;
      const step = $.evolve({ rendered });
      const url = $.model.url;
      return url !== null &&
        $.model.content === null &&
        $.model.unsupported === null &&
        needsText($.props.attachment, rendered)
        ? step.run(ReadAttachmentText.make({ url, sizeBytes: $.props.attachment.sizeBytes }))
        : step;
    },
    ToggledWrap: ($) => $.evolve({ wrapOverride: !wrapOf($.model) }),
    ChangedWordWrap: ($, { wordWrap }) => $.evolve({ wordWrap }),
    PressedCopy: ($) =>
      $.model.content === null ? $ : $.run(CopyAttachmentText.make({ text: $.model.content.text })),
    SucceededCopy: ($) => $.evolve({ copied: true }),
    FailedCopy: ($, { message }) =>
      $.send(
        Toast.Owner,
        Toast.add({
          id: `attachment-copy:${$.props.attachment.attachmentId}`,
          variant: "error",
          title: messagesFor($.reads.i18n.locale)(msg("Could not copy file")),
          description: message,
        }),
      ),
    PressedSave: ($) =>
      $.model.saving
        ? $
        : $.evolve({ saving: true }).run(
            SaveAttachment.make({
              attachment: $.props.attachment,
              ...($.props.localUrl === undefined ? {} : { localUrl: $.props.localUrl }),
            }),
          ),
    FinishedSave: ($, { error }) => {
      const step = $.evolve({ saving: false });
      if (error === null) return step;
      const m = messagesFor($.reads.i18n.locale);
      return step.send(
        Toast.Owner,
        Toast.add({
          id: `attachment-save:${$.props.attachment.attachmentId}`,
          variant: "error",
          title: m(msg("Could not save file")),
          description: resolveMarkedText(error, m),
        }),
      );
    },
    ChangedAttachable: ($, { attachable }) => $.evolve({ attachable }),
    PressedAddToChat: ($) => {
      const threadId = $.props.attachTo;
      return threadId === undefined || $.model.attaching || !$.model.attachable
        ? $
        : $.evolve({ attaching: true }).run(
            AttachAttachmentFile.make({ threadId, attachment: $.props.attachment }),
          );
    },
    FinishedAddToChat: ($) => $.evolve({ attaching: false }),
    PressedFindShortcut: ($) => $.evolve({ findRequest: (request) => request + 1 }),
    PressedRemove: ($) => $.emit(AttachmentPreviewEvents.RequestedRemove()),
    PressedClose: ($) => $.emit(AttachmentPreviewEvents.RequestedClose()),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
    Reconnected: ($) => $.evolve({ reconnects: (count) => count + 1 }),
  },
  subscriptions: ({ props, model }) => [
    // apps/web's AttachmentFilePreview: a frame tells no cut page from a whole one, so an open
    // page or PDF frame loads again once the connection is back.
    props.environmentId !== undefined &&
      model.url !== null &&
      ((kindOf(props.attachment) === "html" && model.rendered) ||
        kindOf(props.attachment) === "pdf") &&
      Subscription.make("reconnected", [props.environmentId], ([environmentId]) =>
        reconnected(environmentId).pipe(Stream.map(() => AttachmentPreviewMessage.Reconnected())),
      ),
    props.attachTo !== undefined &&
      Subscription.make("attach-target", props.attachTo, (threadId) =>
        Stream.unwrap(
          Effect.map(PreviewComposerInbox, (inbox) =>
            inbox
              .acceptingPreviewFiles(threadId)
              .pipe(
                Stream.map((attachable) =>
                  AttachmentPreviewMessage.ChangedAttachable({ attachable }),
                ),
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
            Stream.map((wordWrap) => AttachmentPreviewMessage.ChangedWordWrap({ wordWrap })),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const { attachment, theme } = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const kind = kindOf(attachment);
    const mode = renderedModeOf(attachment);
    const rendered = mode !== null && model.rendered;
    const wrap = wrapOf(model);
    const url = model.url;
    const textNeeded = needsText(attachment, model.rendered);
    // A rendered HTML page keeps its loaded source, which must not leave its notice or copy behind.
    const content = textNeeded ? model.content : null;
    const unsupported = textNeeded ? model.unsupported : null;
    // Past 1 MB a text file shows in full from its URL, as apps/web's large text viewer.
    const largeText = kind === "text" && content?.truncated === true;
    const showsRawText =
      model.error === null &&
      textNeeded &&
      content !== null &&
      !(
        rendered &&
        (mode === "table" || mode === "markdown" || mode === "mermaid" || mode === "notebook")
      );
    const tips: Tips<AttachmentPreviewMessage> = {
      openId: model.tooltip,
      onOpen: (id) => AttachmentPreviewMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => AttachmentPreviewMessage.RequestedCloseTooltip({ id }),
    };
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");

    const source = (text: string) =>
      h.div
        .attr("aria-label", m(msg("File contents")))
        .key("src")
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background outline-none")
        .onMount(
          RenderPierreFile({
            fileName: attachment.name,
            contents: text,
            theme,
            wrap,
          }),
        );
    const markdown = (text: string) =>
      h.div
        .key(`md:${theme}`)
        .class(
          "t3-markdown scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5 text-sm leading-relaxed text-foreground",
        )
        // Space pages the preview rather than typing into the composer, as apps/web's.
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .onMount(MountWordsMarkdown({ markdown: text, theme, locale: h.reads.i18n.locale }));

    const textBody = (text: string) => {
      if (rendered && mode === "table") {
        return LargeTextPreview(h, {
          fallback: () => SurfaceLoading(h, m),
          key: `table:${attachment.attachmentId}`,
          props: {
            url: "",
            text,
            name: attachment.name,
            preview: "",
            sizeBytes: attachment.sizeBytes,
            theme,
            wrap,
            delimiter: filePreviewDelimiter(attachment),
            markdownCwd: null,
          },
        });
      }
      if (rendered && mode === "markdown") {
        return RenderedMarkdownFind(h, {
          key: `find:${attachment.attachmentId}`,
          props: { request: model.findRequest, keybindings: keybindingsOf(h.queries.config) },
          slots: { content: markdown(text) },
        });
      }
      // The chat's mermaid fence draws the diagram, as apps/web's MermaidFilePreview.
      if (rendered && mode === "mermaid") return markdown(`\`\`\`mermaid\n${text}\n\`\`\``);
      if (rendered && mode === "notebook") {
        return NotebookPreview(h, {
          key: `notebook:${attachment.attachmentId}`,
          props: { text, sizeBytes: attachment.sizeBytes, theme },
        });
      }
      return source(text);
    };

    // apps/web's isLocalFile: a file still on this device, or on an environment running on this
    // machine, has no download limit.
    const isLocalFile =
      url?.startsWith("blob:") === true ||
      (AsyncResult.isSuccess(h.queries.clientHost) && h.queries.clientHost.value);
    const viewer = { url: url ?? "", name: attachment.name, theme, isLocalFile };
    const fallback = () => SurfaceLoading(h, m);
    const basename = attachment.name.split(/[\\/]/).at(-1) ?? "";
    const dot = basename.lastIndexOf(".");
    const extension = dot > 0 && dot < basename.length - 1 ? basename.slice(dot + 1) : null;
    const body =
      model.error !== null
        ? SurfaceFailure(
            h,
            m,
            resolveMarkedText(model.error, m),
            AttachmentPreviewMessage.PressedRetry(),
          )
        : url === null || (textNeeded && content === null && unsupported === null)
          ? SurfaceLoading(h, m)
          : largeText && content !== null
            ? LargeTextPreview(h, {
                fallback,
                key: `large:${url}:${rendered}`,
                props: {
                  url,
                  name: attachment.name,
                  preview: content.text,
                  sizeBytes: attachment.sizeBytes,
                  isLocalFile,
                  theme,
                  wrap,
                  delimiter: rendered && mode === "table" ? filePreviewDelimiter(attachment) : null,
                  markdownCwd: null,
                },
              })
            : textNeeded && content !== null
              ? textBody(content.text)
              : kind === "archive" || kind === "sqlite"
                ? BinaryPreview(h, { fallback, key: `binary:${url}`, props: { ...viewer, kind } })
                : kind === "docx" || kind === "xlsx" || kind === "pptx"
                  ? OpenXmlPreview(h, {
                      fallback,
                      key: `openxml:${url}`,
                      props: { ...viewer, kind },
                    })
                  : kind === "odt" ||
                      kind === "ods" ||
                      kind === "odp" ||
                      kind === "rtf" ||
                      kind === "epub"
                    ? OfficePreview(h, {
                        fallback,
                        key: `office:${url}`,
                        props: { ...viewer, kind },
                      })
                    : kind === "font"
                      ? FontPreview(h, { key: `font:${url}`, props: { url } })
                      : kind === "pdf"
                        ? usesBrowserPdfViewer(isLocalFile)
                          ? PdfPage(h, attachment.name, url, model.reconnects)
                          : PdfPreview(h, {
                              fallback,
                              key: `pdf:${url}`,
                              props: {
                                url,
                                name: attachment.name,
                                isLocalFile,
                                reconnects: model.reconnects,
                                keybindings: keybindingsOf(h.queries.config),
                              },
                            })
                        : kind === "html" && model.rendered
                          ? // An opaque origin keeps the page away from the app's session and storage.
                            h.iframe
                              .key(`page:${url}:${model.reconnects}`)
                              .attr("src", url)
                              .attr("title", attachment.name)
                              .attr(
                                "sandbox",
                                "allow-scripts allow-forms allow-popups allow-downloads",
                              )
                              .style({ backgroundColor: "Canvas" })
                              .class("min-h-0 flex-1 border-0")
                          : kind === "image"
                            ? h.div
                                .class(
                                  "flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-4 bg-checkerboard",
                                )
                                .children(
                                  h.img
                                    .attr("src", url)
                                    .attr("alt", attachment.name)
                                    .class("max-h-full max-w-full object-contain"),
                                )
                            : kind === "video"
                              ? h.div
                                  .class("flex min-h-0 flex-1 items-center justify-center bg-black")
                                  .children(
                                    h.video
                                      .onMount(CancelDetachedMedia({}))
                                      .attr("src", url)
                                      .attr("controls", "")
                                      .attr("playsinline", "")
                                      .attr("aria-label", attachment.name)
                                      .class("max-h-full max-w-full"),
                                  )
                              : kind === "audio" && browserCanPlayAudio(attachment)
                                ? h.div
                                    .class(
                                      "flex min-h-0 flex-1 items-center justify-center bg-background p-4",
                                    )
                                    .children(
                                      h.audio
                                        .onMount(CancelDetachedMedia({}))
                                        .attr("src", url)
                                        .attr("controls", "")
                                        .attr("aria-label", attachment.name)
                                        .class("w-full max-w-md"),
                                    )
                                : h.div
                                    .class(
                                      "flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center",
                                    )
                                    .children(
                                      h.p
                                        .class("text-sm font-medium")
                                        .children(m(msg("No preview for this file"))),
                                      h.p
                                        .class(
                                          "max-w-sm text-xs leading-relaxed text-muted-foreground",
                                        )
                                        .children(
                                          unsupported !== null
                                            ? resolveMarkedText(unsupported, m)
                                            : extension === null
                                              ? m(
                                                  msg(
                                                    "Save it to open in an app that supports this format.",
                                                  ),
                                                )
                                              : m(
                                                  msg`Save it to open in an app that supports ${{ extension }} files.`,
                                                ),
                                        ),
                                    );

    const header = h.div
      .attr("data-surface-subheader", "")
      .class(SUBHEADER_CLASS)
      .children(
        h.div
          .class("flex min-w-0 flex-1 items-center text-xs")
          .children(
            h.span
              .class("shrink-0 px-0.5 text-muted-foreground")
              .children(h.props.origin ?? m(msg("Attachment"))),
            LucideIcon(h, ChevronRight, { size: 14 }).attr(
              "class",
              "mx-1 size-3.5 shrink-0 text-muted-foreground/60",
            ),
            h.span
              .attr("aria-current", "page")
              .attr("dir", textDirection(attachment.name))
              .class("min-w-0 truncate px-0.5 font-medium text-foreground")
              .children(attachment.name),
            attachment.sizeBytes > 0
              ? h.span
                  .class("ml-2 shrink-0 text-muted-foreground")
                  .children(formatAttachmentSize(attachment.sizeBytes, m, localeOf(m)))
              : null,
          ),
        showsRawText
          ? IconToggle(h, tips, {
              id: "wrap",
              label: wrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
              pressed: wrap,
              onToggle: AttachmentPreviewMessage.ToggledWrap(),
              children: icon(TextWrap),
            })
          : null,
        mode !== null
          ? IconToggle(h, tips, {
              id: "rendered",
              label: renderedToggleLabel(mode, model.rendered, m),
              pressed: model.rendered,
              onToggle: AttachmentPreviewMessage.ToggledRendered(),
              children: model.rendered ? icon(Code2) : mode === "table" ? icon(Table2) : icon(Eye),
            })
          : null,
        model.error === null && content !== null && !largeText
          ? IconButton(h, tips, {
              id: "copy",
              label: model.copied
                ? m(msg("Copied"))
                : content.truncated
                  ? m(msg("Copy preview"))
                  : m(msg("Copy contents")),
              onPress: AttachmentPreviewMessage.PressedCopy(),
              children: model.copied ? Icons.check(h, 13) : icon(Copy),
            })
          : null,
        url !== null
          ? IconButton(h, tips, {
              id: "save",
              label: model.saving ? m(msg("Preparing file…")) : m(msg("Save file")),
              onPress: AttachmentPreviewMessage.PressedSave(),
              disabled: model.saving,
              children: icon(Download),
            })
          : null,
        model.attachable && url !== null
          ? IconButton(h, tips, {
              id: "add-to-chat",
              label: m(msg("Add to chat")),
              onPress: AttachmentPreviewMessage.PressedAddToChat(),
              disabled: model.attaching,
              children: icon(MessageSquarePlus),
            })
          : null,
        h.props.removable === true
          ? IconButton(h, tips, {
              id: "remove",
              label: m(msg("Remove from draft")),
              onPress: AttachmentPreviewMessage.PressedRemove(),
              children: icon(Trash2),
            })
          : null,
        h.props.closable === true
          ? IconButton(h, tips, {
              id: "close",
              label: m(msg({ context: "button, closes the file preview" })`Close`),
              onPress: AttachmentPreviewMessage.PressedClose(),
              children: icon(X),
            })
          : null,
      );

    const findable =
      rendered && mode === "markdown" && model.error === null && content !== null && !largeText;
    const keybindings = keybindingsOf(h.queries.config);
    return (
      h.div
        .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
        // apps/web: the find shortcut works from anywhere in the preview, such as its header.
        .on(
          "keydown",
          (press) =>
            findable &&
            !press.composing &&
            resolveShortcutCommand(press, { keybindings, context: { previewFocus: true } }) ===
              "preview.find"
              ? AttachmentPreviewMessage.PressedFindShortcut()
              : undefined,
          { preventDefault: true },
        )
        .children(
          header,
          content?.truncated === true && !largeText
            ? SurfaceNotice(
                h,
                attachment.sizeBytes > 0
                  ? m(
                      msg`Preview limited to the first 1 MB of a ${{ size: new Intl.NumberFormat(h.reads.i18n.locale).format(attachment.sizeBytes) }} byte file. Save the file to read it in full.`,
                    )
                  : m(msg("Preview limited to the first 1 MB. Save the file to read it in full.")),
              )
            : null,
          body,
        )
    );
  },
});

export const AttachmentPreview = AttachmentPreviewNoDeps.pipe(
  Component.provide(MintAttachmentUrl.layer),
  Component.provide(LiveServerConfig.layer),
  Component.provide(LiveClientHostEnvironment.layer),
  Component.provide(ReadAttachmentText.layer),
  Component.provide(SaveAttachment.layer),
  Component.provide(AttachAttachmentFile.layer),
);
