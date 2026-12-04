import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ThreadId } from "@t3tools/contracts";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { Spinner } from "../../ui/index.ts";
import {
  PreviewFailure,
  previewFailureText,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";

// apps/web's LargeFilePreview: a file past the 1 MB read. Up to 64 MB its whole text downloads
// and shows highlighted; tables, and files too large to hold or lay out, use apps/web's
// worker-backed plain viewer (`largeText.worker.ts`), which indexes the file off the main thread.

const FULL_TEXT_MAX_BYTES = 64 * 1024 * 1024;
// Browsers stop laying out an element near 33.5M px; about 22 px per rendered line.
const RENDERED_MAX_LINES = 1_200_000;
// Pierre keeps every token of a highlighted file in memory (pierre's DEFAULT_TOKENIZE_MAX_LENGTH).
const HIGHLIGHT_MAX_LINES = 100_000;
const PREVIEW_PAGE_ROWS = 32;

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
  /** A small table's text, which the worker reads instead of `url` (apps/web's table preview). */
  text: Schema.optional(Schema.String),
  /** The thread whose asset URLs load the Markdown's workspace images. */
  threadId: Schema.optional(ThreadId),
});

const TextMeta = Schema.Struct({
  count: Schema.Number,
  columns: Schema.Number,
  columnsTruncated: Schema.Boolean,
  complete: Schema.Boolean,
  sizeBytes: Schema.optional(Schema.Number),
});
type TextMeta = typeof TextMeta.Type;

const LargeTextPreviewModel = Schema.Struct({
  plain: Schema.Boolean,
  /** The full text downloaded so far, and whether it has all arrived. */
  text: Schema.String,
  done: Schema.Boolean,
  meta: Schema.NullOr(TextMeta),
  error: Schema.NullOr(PreviewFailure),
  attempt: Schema.Number,
});

const LargeTextPreviewMessage = UiSchema.TaggedEnum({
  ReceivedText: { text: Schema.String },
  FinishedText: {},
  FellBackToPlain: {},
  ReceivedMeta: { meta: TextMeta },
  FailedViewer: { failure: PreviewFailure },
  PressedRetry: {},
});

const countLineBreaks = (text: string, prevCr = false) => {
  let lines = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13 || (code === 10 && !prevCr)) lines += 1;
    prevCr = code === 13;
  }
  return lines;
};

/** Estimates the whole file's lines from the preview, so highlighting is decided once. */
const estimatedLines = (preview: string, sizeBytes: number) =>
  ((countLineBreaks(preview) + 1) / Math.max(1, new TextEncoder().encode(preview).length)) *
  sizeBytes;

interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

class DownloadText extends Command.Service<DownloadText>()("t3/files/DownloadLargeText", {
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
            Stream.unwrap,
            // Drops a leading BOM, as the 1 MB preview read does.
            Stream.decodeText,
            Stream.scan(
              (): Downloaded => ({ text: "", lines: 1, cr: false }),
              (file: Downloaded, chunk: string): Downloaded => ({
                text: file.text + chunk,
                lines: file.lines + countLineBreaks(chunk, file.cr),
                cr: chunk ? chunk.endsWith("\r") : file.cr,
              }),
            ),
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

type TextPreviewResult =
  | ({ readonly type: "meta" } & TextMeta)
  | { readonly type: "page"; readonly index: number; readonly rows: string[][] }
  | { readonly type: "copy"; readonly text: string }
  | ({ readonly type: "error"; readonly operation: "open" | "page" | "copy" } & PreviewFailure);

type ViewerEvent =
  | { readonly _tag: "meta"; readonly meta: TextMeta }
  | { readonly _tag: "failed"; readonly failure: PreviewFailure };

const LINE_HEIGHT = 20;
const TABLE_ROW_HEIGHT = 28;
const TABLE_COLUMN_WIDTH = 160;
const GUTTER_WIDTH = 56;
// Taller spacers stop laying out, so a longer file maps its rows onto this scroll range.
const MAX_SCROLL_HEIGHT = 8_000_000;
const MAX_CACHED_PAGES = 12;

/**
 * apps/web's large text worker behind a windowed list: the worker indexes the file and sends
 * 32-row pages as they scroll into view. The first row of a table is its sticky header.
 */
const MountLargeTextWorker = Mount.makeStream(
  "LargeTextWorker",
  {
    args: {
      url: Schema.String,
      text: Schema.NullOr(Schema.String),
      sizeBytes: Schema.Number,
      delimiter: Schema.NullOr(Schema.Literals([",", "\t"])),
      name: Schema.String,
    },
  },
  (node: HTMLDivElement, args) =>
    Stream.callback<ViewerEvent>((queue) =>
      Effect.gen(function* () {
        if (typeof Worker === "undefined") return;
        const table = args.delimiter !== null;
        const rowHeight = table ? TABLE_ROW_HEIGHT : LINE_HEIGHT;
        const worker = new Worker(
          new URL("../../../../web/src/components/files/largeText.worker.ts", import.meta.url),
          { type: "module" },
        );
        const pages = new Map<number, ReadonlyArray<ReadonlyArray<string>>>();
        const pending = new Set<number>();
        let meta: TextMeta | null = null;
        let frame = 0;

        const header = document.createElement("div");
        header.className =
          "sticky top-0 z-10 flex w-max min-w-full border-b border-border bg-muted font-medium";
        const spacer = document.createElement("div");
        spacer.className = "relative w-max min-w-full";
        const layer = document.createElement("div");
        layer.className = "absolute left-0 w-max min-w-full";
        spacer.append(layer);
        node.replaceChildren(...(table ? [header] : []), spacer);
        node.setAttribute("aria-label", args.name);

        const cell = (text: string, className: string, width?: number) => {
          const element = document.createElement("div");
          element.className = className;
          if (width !== undefined) element.style.width = `${width}px`;
          element.textContent = text;
          return element;
        };
        const row = (index: number, cells: ReadonlyArray<string> | undefined, columns: number) => {
          const element = document.createElement("div");
          element.className = "flex";
          element.style.height = `${rowHeight}px`;
          element.append(
            cell(
              String(table ? index : index + 1),
              "sticky left-0 shrink-0 border-r border-border bg-background px-2 text-right text-muted-foreground tabular-nums select-none",
              GUTTER_WIDTH,
            ),
          );
          if (table) {
            for (let column = 0; column < columns; column += 1) {
              element.append(
                cell(
                  cells?.[column] ?? "",
                  "shrink-0 truncate border-r border-b border-border/40 px-3 py-1",
                  TABLE_COLUMN_WIDTH,
                ),
              );
            }
          } else {
            element.append(cell(cells?.[0] ?? "", "whitespace-pre px-3 text-foreground"));
          }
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
          if (meta === null) return;
          const first = table ? 1 : 0;
          const count = Math.max(0, meta.count - first);
          const total = count * rowHeight;
          const height = Math.min(total, MAX_SCROLL_HEIGHT);
          spacer.style.height = `${height}px`;
          const viewport = node.clientHeight - (table ? header.offsetHeight : 0);
          const range = height - viewport;
          const virtualTop =
            range > 0 ? (node.scrollTop / range) * Math.max(0, total - viewport) : 0;
          const start = Math.floor(virtualTop / rowHeight);
          const end = Math.min(count, start + Math.ceil(viewport / rowHeight) + 2);
          layer.style.top = `${node.scrollTop - (virtualTop % rowHeight)}px`;
          const rows: Array<HTMLDivElement> = [];
          for (let index = start; index < end; index += 1) {
            const source = index + first;
            request(Math.floor(source / PREVIEW_PAGE_ROWS));
            rows.push(row(source, rowAt(source), meta.columns));
          }
          layer.replaceChildren(...rows);
          if (table) {
            const titles = rowAt(0);
            if (titles !== undefined && header.childElementCount === 0) {
              header.append(
                cell("", "sticky left-0 shrink-0 border-r border-border bg-muted", GUTTER_WIDTH),
                ...Array.from({ length: meta.columns }, (_, column) =>
                  cell(
                    titles[column] ?? "",
                    "shrink-0 truncate border-r border-border/40 px-3 py-1.5 text-left",
                    TABLE_COLUMN_WIDTH,
                  ),
                ),
              );
            }
          }
        };
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(draw);
        };

        worker.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
          const result = event.data;
          if (result.type === "meta") {
            const { type: _type, ...next } = result;
            meta = next;
            Queue.offerUnsafe(queue, { _tag: "meta", meta: next });
            schedule();
          } else if (result.type === "page") {
            pending.delete(result.index);
            pages.delete(result.index);
            pages.set(result.index, result.rows);
            if (pages.size > MAX_CACHED_PAGES) {
              const evicted = [...pages.keys()].find((key) => key !== 0);
              if (evicted !== undefined) pages.delete(evicted);
            }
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
            delimiter: args.delimiter,
          },
          [],
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (frame !== 0) cancelAnimationFrame(frame);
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

const failureText = (m: M, failure: PreviewFailure) =>
  failure.code === "text-viewer-failed"
    ? m(msg("Could not load the text viewer. Close the file and try again."))
    : previewFailureText(m, failure);

const countFormat = new Intl.NumberFormat();

const metaText = (m: M, meta: TextMeta, table: boolean) => {
  // Counts appear once indexing ends; the prefix count alone would understate the file.
  if (!meta.complete) return "";
  const rows = Math.max(0, meta.count - 1);
  const columns = meta.count > 0 ? meta.columns : 0;
  const counts = table
    ? `${m(
        msg`${plural({ count: rows }, { one: part`${{ formatted: countFormat.format(rows) }} row`, other: part`${{ formatted: countFormat.format(rows) }} rows` })}`,
      )} · ${m(
        msg`${plural({ count: columns }, { one: part`${{ formatted: countFormat.format(columns) }} column`, other: part`${{ formatted: countFormat.format(columns) }} columns` })}`,
      )}`
    : m(
        msg`${plural({ count: meta.count }, { one: part`${{ formatted: countFormat.format(meta.count) }} line`, other: part`${{ formatted: countFormat.format(meta.count) }} lines` })}`,
      );
  return meta.sizeBytes === undefined
    ? counts
    : `${counts} · ${formatAttachmentSize(meta.sizeBytes, m, localeOf(m))}`;
};

const LargeTextPreviewNoDeps = Html.component({
  name: "LargeTextPreview",
  props: LargeTextPreviewProps,
  model: LargeTextPreviewModel,
  message: LargeTextPreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) => {
    const plain =
      $.props.delimiter !== null ||
      $.props.sizeBytes > FULL_TEXT_MAX_BYTES ||
      ($.props.markdownCwd === null &&
        estimatedLines($.props.preview, $.props.sizeBytes) > HIGHLIGHT_MAX_LINES);
    const model = $.set({ plain, text: "", done: false, meta: null, error: null, attempt: 0 });
    return plain ? model : model.run(DownloadText.make({ url: $.props.url }));
  },
  update: {
    ReceivedText: ($, { text }) => ($.model.plain ? $ : $.evolve({ text })),
    FinishedText: ($) => ($.model.plain ? $ : $.evolve({ done: true })),
    FellBackToPlain: ($) => $.evolve({ plain: true, text: "", done: false }),
    ReceivedMeta: ($, { meta }) => $.evolve({ meta }),
    FailedViewer: ($, { failure }) => $.evolve({ error: failure }),
    PressedRetry: ($) => $.evolve({ error: null, meta: null, attempt: (value) => value + 1 }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    if (!model.plain && props.markdownCwd !== null) {
      return h.div.class("min-h-0 flex-1 overflow-y-auto").children(
        ChatMarkdown(h, {
          key: "markdown",
          props: {
            markdown: shownText(model, props.preview),
            theme: props.theme,
            className: "t3-words-markdown t3-chat-markdown mx-auto max-w-4xl px-6 py-5",
            findText: false,
            cwd: props.markdownCwd,
            ...(props.threadId ? { threadId: props.threadId } : {}),
          },
        }),
      );
    }
    if (!model.plain) {
      return h.div
        .attr("aria-label", m(msg("File contents")))
        .key(`large:${props.url}`)
        .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background")
        .children(
          h.div.onMount(
            RenderPierreFile({
              fileName: props.name,
              contents: shownText(model, props.preview),
              theme: props.theme,
              wrap: props.wrap,
              query: "",
              activeMatch: 0,
              revealLine: 0,
              commentable: false,
            }).pipe(Mount.map(() => LargeTextPreviewMessage.FinishedText())),
          ),
        );
    }
    if (model.error !== null) {
      return SurfaceFailure(
        h,
        m,
        failureText(m, model.error),
        LargeTextPreviewMessage.PressedRetry(),
      );
    }
    const meta = model.meta;
    const table = props.delimiter !== null;
    return h.div.class("relative flex min-h-0 flex-1 flex-col").children(
      h.div
        .attr("role", "status")
        .class(
          "flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums",
        )
        .children(meta === null ? "" : metaText(m, meta, table)),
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
              delimiter: props.delimiter,
              name: props.name,
            }).pipe(
              Mount.map((event: ViewerEvent) =>
                event._tag === "meta"
                  ? LargeTextPreviewMessage.ReceivedMeta({ meta: event.meta })
                  : LargeTextPreviewMessage.FailedViewer({ failure: event.failure }),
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
