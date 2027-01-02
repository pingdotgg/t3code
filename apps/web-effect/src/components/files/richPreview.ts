import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import {
  type FilePreviewScroll,
  filePreviewRestoreScrollMessage,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { isWorkspaceFontPreviewPath } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { storedJson } from "../../lib/storage.ts";
import { isElectron } from "../../lib/desktop.ts";
import { selectAllWithin } from "./openXml/workerClient.ts";

// apps/web's table, notebook and font previews, for the file kinds their shared parsers cover.

/** A file with a rendered view and a source toggle, as apps/web's preview modes. */
export type RenderedKind = "markdown" | "table" | "notebook" | "html" | "mermaid";

export const isHtmlPath = (path: string) => /\.html?$/i.test(path);
export const isMermaidPath = (path: string) => /\.(mmd|mermaid)$/i.test(path);

export const renderedKindOf = (path: string, markdown: boolean): RenderedKind | null =>
  isMermaidPath(path)
    ? "mermaid"
    : markdown
      ? "markdown"
      : filePreviewDelimiter({ name: path }) !== null
        ? "table"
        : /\.ipynb$/i.test(path)
          ? "notebook"
          : isHtmlPath(path)
            ? "html"
            : null;

export const isFontPath = (path: string) => isWorkspaceFontPreviewPath(path.toLowerCase());

// apps/web remembers each mode's choice for every file: Markdown starts as source, the rest
// rendered. A notebook is always rendered, as apps/web's notebook document preview.
const renderedStores = {
  markdown: { store: storedJson("t3code.renderMarkdown", Schema.Boolean), initial: false },
  table: { store: storedJson("t3code.renderTable", Schema.Boolean), initial: true },
  html: { store: storedJson("t3code.renderBrowserFile", Schema.Boolean), initial: true },
  mermaid: { store: storedJson("t3code.renderMermaid", Schema.Boolean), initial: true },
} as const;

// apps/web's chat file dialog reads one file: its Markdown opens rendered, remembered apart.
const dialogMarkdown = {
  store: storedJson("t3code.renderMarkdownInDialog", Schema.Boolean),
  initial: true,
};

const renderedStore = (kind: Exclude<RenderedKind, "notebook">, dialog: boolean) =>
  dialog && kind === "markdown" ? dialogMarkdown : renderedStores[kind];

/** Whether a file of `kind` opens rendered, from the reader's last choice. */
export const prefersRendered = (kind: RenderedKind | null, dialog = false): boolean => {
  if (kind === null) return false;
  if (kind === "notebook") return true;
  const { store, initial } = renderedStore(kind, dialog);
  return store.readOr(initial);
};

/** The silent Command that remembers the choice, or null for a kind that has no toggle. */
export const saveRendered = (kind: RenderedKind | null, rendered: boolean, dialog = false) =>
  kind === null || kind === "notebook" ? null : renderedStore(kind, dialog).store.save(rendered);

/** apps/web's "Open in panel" from the dialog: the panel shows Markdown as it was being read. */
export const keepDialogMarkdownView = () =>
  renderedStores.markdown.store.save(dialogMarkdown.store.readOr(dialogMarkdown.initial));

/** apps/web's preview-mode toggle labels. */
export const renderedToggleLabel = (m: Messages, kind: RenderedKind, rendered: boolean) => {
  switch (kind) {
    case "mermaid":
      return rendered ? m(msg("Show Mermaid source")) : m(msg("Show rendered diagram"));
    case "markdown":
      return rendered ? m(msg("Show markdown source")) : m(msg("Show rendered markdown"));
    case "html":
      return rendered ? m(msg("Show HTML source")) : m(msg("Show rendered page"));
    case "table":
    case "notebook":
      return rendered ? m(msg("Show source")) : m(msg("Show table"));
  }
};

const contentKeys = new WeakMap<object, string>();

/** A short digest of a read's text, cached per read, so a view keyed on it remounts on edits. */
export const contentKey = (read: { readonly contents: string }): string => {
  const cached = contentKeys.get(read);
  if (cached !== undefined) return cached;
  let hash = 0x811c9dc5;
  for (let index = 0; index < read.contents.length; index += 1) {
    hash = Math.imul(hash ^ read.contents.charCodeAt(index), 0x01000193);
  }
  const key = `${read.contents.length}:${(hash >>> 0).toString(36)}`;
  contentKeys.set(read, key);
  return key;
};

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 !?&@#%(){}[]";

const fontFamilyFor = (url: string) => {
  let hash = 0;
  for (let index = 0; index < url.length; index += 1) {
    hash = (Math.imul(hash, 31) + url.charCodeAt(index)) | 0;
  }
  return `t3-file-preview-${(hash >>> 0).toString(36)}`;
};

// The face is registered with the document while the specimen shows, so the page's own CSS
// needs no rule for it. Reports once whether the face loaded.
const MountFontFace = Mount.makeStream(
  "FontFace",
  { args: { url: Schema.String, family: Schema.String } },
  (_node: HTMLDivElement, initial) =>
    Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const face = new FontFace(
            initial.family,
            `url("${initial.url.replace(/["\\]/g, "\\$&")}")`,
          );
          document.fonts.add(face);
          face.load().then(
            () => Queue.offerUnsafe(queue, true),
            () => Queue.offerUnsafe(queue, false),
          );
          return face;
        }),
        (face) => Effect.sync(() => document.fonts.delete(face)),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

const FontPreviewMessage = UiSchema.TaggedEnum({ FinishedLoadingFont: { loaded: Schema.Boolean } });

/** apps/web's font specimen: the alphabet and a sample line at several sizes. */
export const FontPreview = Html.component({
  name: "FontPreview",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Struct({ failed: Schema.Boolean }),
  message: FontPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ failed: false }),
  update: { FinishedLoadingFont: ($, { loaded }) => $.evolve({ failed: !loaded }) },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const url = h.props.url;
    if (model.failed) {
      const error = m(msg("The font is damaged or unsupported."));
      return h.div
        .attr("role", "alert")
        .class("flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center")
        .children(
          h.p.class("text-sm font-medium").children(m(msg("No preview for this file"))),
          h.p
            .class("max-w-sm text-xs leading-relaxed text-muted-foreground")
            .children(m(msg`${{ error }} Save it to open in another app.`)),
        );
    }
    const family = fontFamilyFor(url);
    const sample = m(msg("The quick brown fox jumps over the lazy dog."));
    return h.div
      .attr("aria-label", m(msg("Font preview")))
      .class(
        "min-h-0 flex-1 overflow-auto bg-background p-8 text-foreground [overflow-wrap:anywhere]",
      )
      .children(
        h.div
          .key(`font:${url}`)
          .attr("style", `font-family:"${family}"`)
          .onMount(
            MountFontFace({ url, family }).pipe(
              Mount.map((loaded: boolean) => FontPreviewMessage.FinishedLoadingFont({ loaded })),
            ),
          )
          .children(
            h.h1.class("text-[40px] font-normal").children(m(msg("Font preview"))),
            h.p.class("text-2xl leading-snug").children(GLYPHS),
            [12, 16, 24, 40, 64].map((size) =>
              h.p
                .key(`s${size}`)
                .class("mt-4 leading-snug")
                .attr("style", `font-size:${size}px`)
                .children(
                  h.small
                    .class("mb-2 block font-mono text-xs text-muted-foreground")
                    .attr("style", "font-family:ui-monospace,monospace")
                    .children(`${size} px`),
                  sample,
                ),
            ),
          ),
      );
  },
});

// Mermaid lays out DOM before sanitizing its SVG. Refuse resource and config syntax before that
// pass so standalone files cannot initiate requests (apps/web's MermaidViewer).
const UNSAFE_MERMAID =
  /%%\s*\{|^\s*---|<\/?[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im;

/** apps/web's selectRenderedContentOnSelectAll: Cmd/Ctrl+A selects the diagram, not the page. */
const SelectAllInside = Mount.make("MermaidSelectAll", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onKeyDown = (event: KeyboardEvent) => selectAllWithin(node, event);
      node.addEventListener("keydown", onKeyDown);
      return onKeyDown;
    }),
    (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown)),
  ).pipe(Effect.as(Component.noop)),
);

type MermaidOutcome = "drawn" | "unloaded" | { readonly failed: string | null };

/** Draws the diagram into the element; a new source remounts it. */
const MountMermaidFile = Mount.makeStream(
  "MermaidFile",
  { args: { source: Schema.String } },
  (node: HTMLDivElement, { source }) =>
    Stream.callback<MermaidOutcome>((queue) =>
      Effect.acquireRelease(
        Effect.promise(() =>
          import("../../lib/markdown/mermaid.ts")
            .then(({ mountMermaid }) => mountMermaid(node, source.trim()))
            .catch(() => ({ _tag: "Unloaded" }) as const),
        ),
        (result) => Effect.sync(() => (result._tag === "Drawn" ? result.destroy() : undefined)),
      ).pipe(
        Effect.tap((result) =>
          Queue.offer(
            queue,
            result._tag === "Drawn"
              ? "drawn"
              : result._tag === "Unloaded"
                ? "unloaded"
                : { failed: result.message },
          ),
        ),
        Effect.andThen(Effect.never),
      ),
    ),
);

const MermaidOutcomeSchema = Schema.Union([
  Schema.Literals(["drawn", "unloaded"]),
  Schema.Struct({ failed: Schema.NullOr(Schema.String) }),
]);

const MermaidFileMessage = UiSchema.TaggedEnum({
  FinishedDrawing: { outcome: MermaidOutcomeSchema },
});

/** apps/web's MermaidViewer: the file's diagram, or why it cannot be drawn. */
export const MermaidFilePreview = Html.component({
  name: "MermaidFilePreview",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({ outcome: Schema.NullOr(MermaidOutcomeSchema) }),
  message: MermaidFileMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ outcome: null }),
  update: { FinishedDrawing: ($, { outcome }) => $.evolve({ outcome }) },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const text = h.props.text;
    if (UNSAFE_MERMAID.test(text)) {
      return h.div
        .attr("role", "alert")
        .attr("tabindex", "-1")
        .class("min-h-0 flex-1 overflow-auto p-6 text-xs text-muted-foreground outline-none")
        .onMount(SelectAllInside({}))
        .children(
          m(
            msg(
              "This diagram contains resource URLs, markup, node metadata, or custom configuration. Show Mermaid source to inspect it safely.",
            ),
          ),
        );
    }
    const outcome = model.outcome;
    const failure =
      outcome === null || outcome === "drawn"
        ? null
        : outcome === "unloaded"
          ? m(msg("The diagram renderer failed to load."))
          : m(
              msg`Unable to render diagram: ${{ message: outcome.failed ?? m(msg("The diagram could not be rendered.")) }}`,
            );
    return h.div
      .attr("tabindex", "-1")
      .attr("aria-keyshortcuts", "Space Shift+Space")
      .class("min-h-0 flex-1 overflow-auto p-6 outline-none [&_*]:animate-none!")
      .onMount(SelectAllInside({}))
      .children(
        failure === null
          ? null
          : h.p.attr("role", "alert").class("text-xs text-destructive").children(failure),
        h.div
          .key(`mermaid:${text}`)
          .attr("role", "img")
          .attr("aria-label", m(msg("Mermaid diagram")))
          .class("t3-chat-mermaid flex w-full justify-center")
          .onMount(
            MountMermaidFile({ source: text }).pipe(
              Mount.map((outcome: MermaidOutcome) =>
                MermaidFileMessage.FinishedDrawing({ outcome }),
              ),
            ),
          ),
      );
  },
});

/** Reading positions outlive the preview, which unmounts when the file or thread changes. */
const savedScrolls = new Map<string, FilePreviewScroll>();
const SAVED_SCROLL_LIMIT = 100;
const rememberScroll = (key: string, position: FilePreviewScroll) => {
  savedScrolls.delete(key);
  savedScrolls.set(key, position);
  const oldest = savedScrolls.keys().next();
  if (savedScrolls.size > SAVED_SCROLL_LIMIT && !oldest.done) savedScrolls.delete(oldest.value);
};

const popoutPosters = new WeakMap<Window, (target: Window, message: unknown) => void>();

/**
 * The page answers only its parent, so a frame in a popped-out window is posted to from that
 * window's own script, as apps/web's postMessageFrom.
 */
const postMessageFrom = (view: Window, target: Window, message: unknown) => {
  if (view === window) return target.postMessage(message, "*");
  let post = popoutPosters.get(view);
  if (post === undefined) {
    const script = view.document.createElement("script");
    script.textContent = "window.t3PostMessage=function(t,m){t.postMessage(m,'*')}";
    view.document.head.append(script);
    script.remove();
    const posted: unknown = Reflect.get(view, "t3PostMessage");
    if (typeof posted !== "function") return;
    post = (to, data) => Reflect.apply(posted, undefined, [to, data]);
    popoutPosters.set(view, post);
  }
  post(target, message);
};

/**
 * apps/web's FileDocument scroll: the page reports its position (the server's
 * FILE_PREVIEW_SCROLL_SCRIPT), and each load of the same file, after a workspace change or when
 * you come back to the chat, scrolls back there.
 */
export const MountHtmlPageScroll = Mount.make(
  "HtmlPageScroll",
  { args: { positionKey: Schema.String } },
  (node: HTMLIFrameElement, { positionKey }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const view = node.ownerDocument.defaultView ?? window;
        const onMessage = (event: MessageEvent) => {
          if (event.source === null || event.source !== node.contentWindow) return;
          const position = readFilePreviewScroll(event.data);
          if (position !== undefined) rememberScroll(positionKey, position);
        };
        const onLoad = () => {
          const saved = savedScrolls.get(positionKey);
          const page = node.contentWindow;
          if (saved !== undefined && page !== null) {
            postMessageFrom(view, page, filePreviewRestoreScrollMessage(saved));
          }
        };
        view.addEventListener("message", onMessage);
        node.addEventListener("load", onLoad);
        return () => {
          view.removeEventListener("message", onMessage);
          node.removeEventListener("load", onLoad);
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.andThen(Effect.never)),
);

/**
 * apps/web's FileDocument: an HTML file in a sandboxed frame with an opaque origin, so the page
 * cannot reach the app's session or storage. `positionKey` names the file in its thread, so its
 * scroll position outlives the preview.
 */
export const HtmlPage = <M>(
  h: Html.H<M>,
  title: string,
  url: string,
  positionKey: string,
  reloads = 0,
) =>
  h.iframe
    .key(`page:${url}:${reloads}`)
    .attr("src", url)
    .attr("title", title)
    .attr("sandbox", "allow-scripts allow-forms allow-popups allow-downloads")
    .class("min-h-0 w-full flex-1 border-0")
    .style({ backgroundColor: "Canvas" })
    .onMount(MountHtmlPageScroll({ positionKey }));

/**
 * apps/web's PdfDocumentRevision: the browser's own viewer only for a file on this machine, where
 * it shows every page; the Electron shell has no PDF plugin and iOS WebKit embeds show only the
 * first page, so those get the in-app viewer.
 */
export const usesBrowserPdfViewer = (isLocalFile: boolean) =>
  isLocalFile &&
  !isElectron &&
  typeof navigator !== "undefined" &&
  navigator.pdfViewerEnabled &&
  !/iPad|iPhone|iPod/.test(navigator.userAgent) &&
  !(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** apps/web's PdfDocument in a browser: its own viewer, fitted to the width, without the sidebar. */
export const PdfPage = <M>(h: Html.H<M>, title: string, url: string, reloads = 0) =>
  h.iframe
    .key(`pdf:${url}:${reloads}`)
    .attr("src", `${url.split("#", 1)[0]}#navpanes=0&view=FitH`)
    .attr("title", title)
    .class("block h-full min-h-0 w-full flex-1 border-0 bg-white");
