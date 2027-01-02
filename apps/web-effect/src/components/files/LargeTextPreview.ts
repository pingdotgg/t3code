import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import { createLegacyTextEncodingDetector } from "@t3tools/shared/filePreview";
import * as Html from "effect/ui/html/Html";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { Spinner, Toast } from "../../ui/index.ts";
import { ChunkedMarkdown } from "./ChunkedMarkdown.ts";
import {
  DelimitedTablePreview,
  rowHeaderWidth,
  failureText,
  metaText,
  PREVIEW_PAGE_ROWS,
  TextMeta,
  type TextPreviewResult,
} from "./DelimitedTablePreview.ts";
import {
  isDownloadTooLarge,
  PreviewFailure,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";
import { countLineBreaks } from "./lineBreaks.ts";
import { CopyNotice, copyNoticeToast, wholeFileCopy } from "./wholeFileCopy.ts";

// apps/web's LargeFilePreview: a file past the 1 MB read. Up to 64 MB its whole text downloads
// and shows highlighted; files too large to hold or lay out use apps/web's worker-backed plain
// viewer (`largeText.worker.ts`), which indexes the file off the main thread. Tables, of any
// size, are DelimitedTablePreview's, as in apps/web.

const FULL_TEXT_MAX_BYTES = 64 * 1024 * 1024;
// Browsers stop laying out an element near 33.5M px; about 22 px per rendered line.
const RENDERED_MAX_LINES = 1_200_000;
// Pierre keeps every token of a highlighted file in memory (pierre's DEFAULT_TOKENIZE_MAX_LENGTH).
const HIGHLIGHT_MAX_LINES = 100_000;

const LargeTextPreviewProps = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  preview: Schema.String,
  sizeBytes: Schema.Number,
  theme: Schema.Literals(["dark", "light"]),
  wrap: Schema.Boolean,
  delimiter: Schema.NullOr(Schema.Literals([",", "\t"])),
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  markdownCwd: Schema.NullOr(Schema.String),
  /** The Markdown file's folder, which its relative links and images resolve from. */
  markdownBaseDir: Schema.optional(Schema.String),
  /** A small table's text, which the worker reads instead of `url` (apps/web's table preview). */
  text: Schema.optional(Schema.String),
  /** The thread whose asset URLs load the Markdown's workspace images. */
  threadId: Schema.optional(ThreadId),
  /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
  isLocalFile: Schema.optional(Schema.Boolean),
  /** Names rendered Markdown per environment and thread, so its reading position is kept. */
  positionKey: Schema.optional(Schema.String),
  /** Bumped by each find shortcut the preview takes, for rendered Markdown. */
  findRequest: Schema.optional(Schema.Number),
  /** The keymap that names the find shortcut. */
  keybindings: Schema.optional(ResolvedKeybindingsConfig),
});

const LargeTextPreviewModel = Schema.Struct({
  plain: Schema.Boolean,
  /** The full text downloaded so far, and whether it has all arrived. */
  text: Schema.String,
  done: Schema.Boolean,
  meta: Schema.NullOr(TextMeta),
  error: Schema.NullOr(PreviewFailure),
  attempt: Schema.Number,
  /** Load anyway was pressed for a file past the viewer's download limit. */
  loadAnyway: Schema.Boolean,
});

const LargeTextPreviewMessage = UiSchema.TaggedEnum({
  ReceivedText: { text: Schema.String },
  FinishedText: {},
  FellBackToPlain: {},
  ReceivedMeta: { meta: TextMeta },
  FailedViewer: { failure: PreviewFailure },
  PressedRetry: {},
  PressedLoadAnyway: {},
  NoticedCopy: { notice: CopyNotice },
});

/** Estimates the whole file's lines from the preview, so highlighting is decided once. */
const estimatedLines = (preview: string, sizeBytes: number) =>
  ((countLineBreaks(preview) + 1) / Math.max(1, new TextEncoder().encode(preview).length)) *
  sizeBytes;

/**
 * apps/web's rule: highlight every line of a file estimated within Pierre's limit, and none of a
 * longer one. Deciding from the full text would highlight the preview, then drop it on arrival.
 */
export const highlightLimit = (preview: string, sizeBytes: number) =>
  estimatedLines(preview, sizeBytes) <= HIGHLIGHT_MAX_LINES ? Number.POSITIVE_INFINITY : 0;

interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

const EMPTY: Downloaded = { text: "", lines: 1, cr: false };
const append = (chunk: string, file = EMPTY): Downloaded => ({
  text: file.text + chunk,
  lines: file.lines + countLineBreaks(chunk, file.cr),
  cr: chunk ? chunk.endsWith("\r") : file.cr,
});

/** apps/web's decodeLegacy: the whole text as GBK or CP949 when it is not UTF-8 and reads as one. */
function decodeLegacy(chunks: ReadonlyArray<Uint8Array>): string | null {
  const strict = (encoding: string) => {
    const decoder = new TextDecoder(encoding, { fatal: true });
    try {
      const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
      return text + decoder.decode();
    } catch {
      return null;
    }
  };
  if (strict("utf-8") !== null) return null;
  const detector = createLegacyTextEncodingDetector();
  for (const chunk of chunks) detector.push(chunk);
  return strict(detector.encoding());
}

/**
 * A download's text so far, read as UTF-8 as it arrives (dropping a leading BOM, as the 1 MB
 * preview read does). Once it ends, text with replacement characters that reads as GBK or CP949
 * is swapped for that text.
 */
export const downloadedText = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) =>
  Stream.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let replaced = false;
    return bytes.pipe(
      Stream.tap((chunk) => Effect.sync(() => chunks.push(chunk))),
      Stream.decodeText,
      Stream.tap((text) => Effect.sync(() => (replaced ||= text.includes("\uFFFD")))),
      Stream.map((text): string | { readonly whole: string } => text),
      Stream.concat(
        Stream.suspend(() => {
          const whole = replaced ? decodeLegacy(chunks) : null;
          return whole === null ? Stream.empty : Stream.make({ whole });
        }),
      ),
      Stream.scan(
        (): Downloaded => EMPTY,
        (file, part) => (typeof part === "string" ? append(part, file) : append(part.whole)),
      ),
    );
  });

export class DownloadText extends Command.Service<DownloadText>()("t3/files/DownloadLargeText", {
  args: { url: Schema.String },
  success: LargeTextPreviewMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      HttpClient.HttpClient,
      (client) =>
        ({ url }: { readonly url: string }) =>
          client.get(url).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.map((response) => response.stream),
            Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
            // The asset token is a path segment, which span URL redaction keeps.
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Stream.unwrap,
            downloadedText,
            Stream.takeUntil(tooLarge),
            // A slow download swaps in what has arrived once a second.
            Stream.groupedWithin(Number.MAX_SAFE_INTEGER, "1 second"),
            Stream.map((swaps) => {
              const file = swaps[swaps.length - 1];
              return file === undefined || tooLarge(file)
                ? LargeTextPreviewMessage.FellBackToPlain()
                : LargeTextPreviewMessage.ReceivedText({ text: file.text });
            }),
            Stream.concat(Stream.succeed(LargeTextPreviewMessage.FinishedText())),
            Stream.catch(() => Stream.succeed(LargeTextPreviewMessage.FellBackToPlain())),
          ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** The text so far in whole lines, so the last row does not flicker; never less than the preview. */
const shownText = (model: { readonly text: string; readonly done: boolean }, preview: string) => {
  if (model.done) return model.text;
  const raw = model.text;
  const text = raw.slice(0, Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1);
  return text.length >= preview.length ? text : preview;
};

type ViewerEvent =
  | CopyNotice
  | { readonly _tag: "meta"; readonly meta: TextMeta }
  | { readonly _tag: "failed"; readonly failure: PreviewFailure };

interface DrawnRow {
  readonly text: string | undefined;
  readonly gutter: number;
  readonly element: HTMLDivElement;
}

const LINE_HEIGHT = 20;
// Taller spacers stop laying out, so a longer file maps its rows onto this scroll range.
const MAX_SCROLL_HEIGHT = 8_000_000;
const MAX_CACHED_PAGES = 12;

/**
 * apps/web's large text worker behind a windowed list: the worker indexes the file and sends
 * 32-line pages as they scroll into view. Tables are DelimitedTablePreview's.
 */
const MountLargeTextWorker = Mount.makeStream(
  "LargeTextWorker",
  {
    args: {
      url: Schema.String,
      text: Schema.NullOr(Schema.String),
      sizeBytes: Schema.Number,
      name: Schema.String,
      allowLargeFile: Schema.Boolean,
    },
  },
  (node: HTMLDivElement, args) =>
    Stream.callback<ViewerEvent>((queue) =>
      Effect.gen(function* () {
        if (typeof Worker === "undefined") return;
        const rowHeight = LINE_HEIGHT;
        const worker = new Worker(
          new URL("../../../../web/src/components/files/largeText.worker.ts", import.meta.url),
          { type: "module" },
        );
        const pages = new Map<number, ReadonlyArray<ReadonlyArray<string>>>();
        const pending = new Set<number>();
        let meta: TextMeta | null = null;
        let announced: TextMeta | null = null;
        let frame = 0;
        // Drawn rows by line, kept while their text and gutter are unchanged so a redraw (a scroll,
        // a page arriving) leaves the rows, and a selection in them, in place.
        let drawn = new Map<number, DrawnRow>();

        const spacer = document.createElement("div");
        spacer.className = "relative w-max min-w-full";
        const layer = document.createElement("div");
        layer.className = "absolute left-0 w-max min-w-full";
        spacer.append(layer);
        node.replaceChildren(spacer);
        node.setAttribute("aria-label", args.name);

        const cell = (text: string, className: string, width?: number) => {
          const element = document.createElement("div");
          element.className = className;
          if (width !== undefined) element.style.width = `${width}px`;
          element.textContent = text;
          return element;
        };
        const row = (index: number, cells: ReadonlyArray<string> | undefined, gutter: number) => {
          const element = document.createElement("div");
          element.className = "flex";
          element.style.height = `${rowHeight}px`;
          element.append(
            cell(
              String(index + 1),
              "sticky left-0 shrink-0 border-r border-border bg-background px-2 text-right text-muted-foreground tabular-nums select-none",
              gutter,
            ),
            cell(cells?.[0] ?? "", "whitespace-pre px-3 text-foreground"),
          );
          // Copying skips an empty block, so a blank line of text needs its own break.
          if (cells !== undefined && !cells[0])
            element.lastElementChild?.append(document.createElement("br"));
          return element;
        };
        const rowAt = (index: number) =>
          pages.get(Math.floor(index / PREVIEW_PAGE_ROWS))?.[index % PREVIEW_PAGE_ROWS];
        const request = (page: number) => {
          if (pages.has(page) || pending.has(page)) return;
          pending.add(page);
          worker.postMessage({ type: "page", index: page }, []);
        };

        const draw = () => {
          frame = 0;
          if (meta === null || meta !== announced) return;
          const count = meta.count;
          const gutter = rowHeaderWidth(count);
          const total = count * rowHeight;
          const height = Math.min(total, MAX_SCROLL_HEIGHT);
          spacer.style.height = `${height}px`;
          const viewport = node.clientHeight;
          const range = height - viewport;
          const virtualTop =
            range > 0 ? (node.scrollTop / range) * Math.max(0, total - viewport) : 0;
          const start = Math.floor(virtualTop / rowHeight);
          const end = Math.min(count, start + Math.ceil(viewport / rowHeight) + 2);
          layer.style.top = `${node.scrollTop - (virtualTop % rowHeight)}px`;
          const next = new Map<number, DrawnRow>();
          for (let index = start; index < end; index += 1) {
            request(Math.floor(index / PREVIEW_PAGE_ROWS));
            const cells = rowAt(index);
            const text = cells?.[0];
            const kept = drawn.get(index);
            next.set(
              index,
              kept !== undefined && kept.text === text && kept.gutter === gutter
                ? kept
                : { text, gutter, element: row(index, cells, gutter) },
            );
          }
          for (const [index, entry] of drawn) if (next.get(index) !== entry) entry.element.remove();
          drawn = next;
          // Kept rows stay in order, so only new ones are inserted and kept ones are never moved.
          let at = layer.firstElementChild;
          for (const { element } of next.values()) {
            if (at === element) at = at.nextElementSibling;
            else layer.insertBefore(element, at);
          }
        };
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(draw);
        };
        // As apps/web, the loading surface stays until the worker's first page has arrived.
        const announce = () => {
          if (meta === null || meta === announced || (meta.count > 0 && !pages.has(0))) return;
          announced = meta;
          Queue.offerUnsafe(queue, { _tag: "meta", meta });
        };

        const copy = wholeFileCopy(node, worker, args.text, (notice) =>
          Queue.offerUnsafe(queue, notice),
        );
        worker.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
          const result = event.data;
          copy.received(result);
          if (result.type === "meta") {
            const { type: _type, ...next } = result;
            meta = next;
            announce();
            schedule();
          } else if (result.type === "page") {
            pending.delete(result.index);
            pages.delete(result.index);
            pages.set(result.index, result.rows);
            if (pages.size > MAX_CACHED_PAGES) {
              const evicted = [...pages.keys()].find((key) => key !== 0);
              if (evicted !== undefined) pages.delete(evicted);
            }
            announce();
            schedule();
          } else if (result.type === "error" && result.operation !== "copy") {
            const { type: _type, operation: _operation, ...failure } = result;
            Queue.offerUnsafe(queue, { _tag: "failed", failure });
          }
        });
        worker.addEventListener("error", () =>
          Queue.offerUnsafe(queue, {
            _tag: "failed",
            failure: { message: "", code: "text-viewer-failed" },
          }),
        );
        node.addEventListener("scroll", schedule, { passive: true });
        const resize = new ResizeObserver(schedule);
        resize.observe(node);
        worker.postMessage(
          {
            type: "open",
            ...(args.text === null ? { src: args.url } : { text: args.text }),
            sizeBytes: args.sizeBytes,
            allowLargeFile: args.allowLargeFile,
            delimiter: null,
          },
          [],
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (frame !== 0) cancelAnimationFrame(frame);
            copy.close();
            resize.disconnect();
            node.removeEventListener("scroll", schedule);
            worker.terminate();
            node.replaceChildren();
          }),
        );
        return yield* Effect.never;
      }),
    ),
);

const LargeTextPreviewNoDeps = Html.component({
  name: "LargeTextPreview",
  props: LargeTextPreviewProps,
  model: LargeTextPreviewModel,
  message: LargeTextPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => {
    const plain = $.props.delimiter !== null || $.props.sizeBytes > FULL_TEXT_MAX_BYTES;
    const model = $.set({
      plain,
      text: "",
      done: false,
      meta: null,
      error: null,
      attempt: 0,
      loadAnyway: false,
    });
    return plain ? model : model.run(DownloadText.make({ url: $.props.url }));
  },
  update: {
    ReceivedText: ($, { text }) => ($.model.plain ? $ : $.evolve({ text })),
    FinishedText: ($) => ($.model.plain ? $ : $.evolve({ done: true })),
    FellBackToPlain: ($) => $.evolve({ plain: true, text: "", done: false }),
    ReceivedMeta: ($, { meta }) => $.evolve({ meta }),
    FailedViewer: ($, { failure }) => $.evolve({ error: failure }),
    PressedRetry: ($) => $.evolve({ error: null, meta: null, attempt: (value) => value + 1 }),
    PressedLoadAnyway: ($) =>
      $.evolve({ error: null, meta: null, attempt: (value) => value + 1, loadAnyway: true }),
    NoticedCopy: ($, { notice }) =>
      $.send(Toast.Owner, copyNoticeToast(messagesFor($.reads.i18n.locale), notice)),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    if (props.delimiter !== null) {
      return DelimitedTablePreview(h, {
        key: `table:${props.url}`,
        props: {
          name: props.name,
          url: props.url,
          text: props.text ?? null,
          sizeBytes: props.sizeBytes,
          delimiter: props.delimiter,
          ...(props.isLocalFile === undefined ? {} : { isLocalFile: props.isLocalFile }),
        },
      });
    }
    if (!model.plain && props.markdownCwd !== null) {
      return ChunkedMarkdown(h, {
        key: "markdown",
        props: {
          text: shownText(model, props.preview),
          loading: !model.done,
          theme: props.theme,
          cwd: props.markdownCwd,
          ...(props.markdownBaseDir ? { baseDir: props.markdownBaseDir } : {}),
          positionKey: props.positionKey ?? props.url,
          findRequest: props.findRequest ?? 0,
          ...(props.keybindings ? { keybindings: props.keybindings } : {}),
          ...(props.threadId ? { threadId: props.threadId } : {}),
        },
      });
    }
    if (!model.plain) {
      // Not keyed on the text: a file that grows or finishes downloading keeps its view and scroll.
      return h.div
        .attr("aria-label", m(msg("File contents")))
        .key(`large:${props.url}`)
        .attr("aria-keyshortcuts", "Space Shift+Space")
        .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background outline-none")
        .onMount(
          RenderPierreFile({
            fileName: props.name,
            contents: shownText(model, props.preview),
            theme: props.theme,
            wrap: props.wrap,
            tokenizeMaxLength: highlightLimit(props.preview, props.sizeBytes),
          }),
        );
    }
    const allowLargeFile = model.loadAnyway || props.isLocalFile === true;
    if (model.error !== null) {
      return isDownloadTooLarge(model.error)
        ? SurfaceFailure(
            h,
            m,
            failureText(m, model.error),
            undefined,
            allowLargeFile
              ? undefined
              : {
                  onPress: LargeTextPreviewMessage.PressedLoadAnyway(),
                  sizeBytes: model.error.sizeBytes,
                  src: props.url,
                },
          )
        : SurfaceFailure(h, m, failureText(m, model.error), LargeTextPreviewMessage.PressedRetry());
    }
    const meta = model.meta;
    return h.div.class("relative flex min-h-0 flex-1 flex-col").children(
      h.div
        .attr("role", "status")
        .class(
          "flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums",
        )
        .children(meta === null ? "" : metaText(m, meta, false)),
      meta?.columnsTruncated === true
        ? SurfaceNotice(
            h,
            m(msg("Showing the first 1,024 columns. Source and Save retain every column.")),
          )
        : null,
      h.div.class("relative flex min-h-0 flex-1 flex-col").children(
        h.div
          .key(`viewer:${props.url}:${model.attempt}`)
          .attr("role", "region")
          .class(
            "min-h-0 flex-1 overflow-auto bg-background font-mono text-[12px] leading-5 contain-strict",
          )
          .onMount(
            MountLargeTextWorker({
              url: props.url,
              text: props.text ?? null,
              sizeBytes: props.sizeBytes,
              name: props.name,
              allowLargeFile,
            }).pipe(
              Mount.map((event: ViewerEvent) =>
                event._tag === "meta"
                  ? LargeTextPreviewMessage.ReceivedMeta({ meta: event.meta })
                  : event._tag === "failed"
                    ? LargeTextPreviewMessage.FailedViewer({ failure: event.failure })
                    : LargeTextPreviewMessage.NoticedCopy({ notice: event }),
              ),
            ),
          ),
        meta === null
          ? h.div.class("absolute inset-0 flex bg-background").children(SurfaceLoading(h, m))
          : meta.count === 0
            ? h.div
                .class(
                  "absolute inset-0 flex items-center justify-center bg-background p-6 text-xs text-muted-foreground",
                )
                .children(m(msg("This file is empty.")))
            : null,
        meta !== null && !meta.complete
          ? h.div
              .class("pointer-events-none absolute right-4 bottom-3 z-20 text-muted-foreground")
              .children(Spinner(h, { size: 16, resolve: m }))
          : null,
      ),
    );
  },
});

export const LargeTextPreview = LargeTextPreviewNoDeps.pipe(Component.provide(DownloadText.layer));
