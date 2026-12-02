import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronLeft, ChevronRight, Headphones, Minus, Pause, Plus, RotateCcw } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, type LucideIconNode, NativeSelect } from "../../ui/index.ts";
import {
  EpubLocation,
  EpubPage,
  MountDocumentFrame,
  MountEpubFrame,
} from "./officePreviewFrames.ts";
import {
  NoPreview,
  PasswordPrompt,
  type PreviewFailure,
  previewErrorText,
  previewFailureText,
  readPreviewBytes,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";

// apps/web's ExtendedOfficeViewer: OpenDocument, RTF and EPUB through apps/web's own worker.

const OFFICE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
const PREVIEW_PAGE_ROWS = 32;
const SHEET_PAGE_CACHE = 12;

const OfficeKind = Schema.Literals(["odt", "ods", "odp", "rtf", "epub"]);

const DocumentResult = Schema.Struct({
  navigation: Schema.Literals(["page", "slide"]),
  pages: Schema.Array(Schema.Struct({ title: Schema.NullOr(Schema.String), html: Schema.String })),
});

const Sheet = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.String)),
  truncated: Schema.Boolean,
  rowCount: Schema.Number,
  columns: Schema.Number,
  rowIndexes: Schema.NullOr(Schema.Array(Schema.Number)),
  columnIndexes: Schema.NullOr(Schema.Array(Schema.Number)),
});
type Sheet = typeof Sheet.Type;

const Book = Schema.Struct({
  first: Schema.Number,
  rtl: Schema.Boolean,
  chapters: Schema.Array(
    Schema.Struct({ title: Schema.NullOr(Schema.String), linear: Schema.Boolean }),
  ),
  contents: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      anchor: Schema.NullOr(Schema.String),
      title: Schema.String,
    }),
  ),
});
type Book = typeof Book.Type;

const ChapterResult = Schema.Struct({
  index: Schema.Number,
  page: Schema.NullOr(EpubPage),
  error: Schema.NullOr(Schema.String),
});

const WorkerRequest = Schema.Union([
  Schema.Struct({ type: Schema.Literal("unlock"), password: Schema.String }),
  Schema.Struct({ type: Schema.Literal("epub-page"), index: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("sheet-page"),
    sheet: Schema.Number,
    index: Schema.Number,
  }),
]);
type WorkerRequest = typeof WorkerRequest.Type;

type RawEpubPage = {
  readonly html: string;
  readonly title?: string | undefined;
  readonly styles?: ReadonlyArray<{ readonly css: string; readonly media: string }>;
  readonly htmlAttrs?: string | undefined;
  readonly bodyAttrs?: string | undefined;
  readonly fixed?: { readonly width: number; readonly height: number } | undefined;
  readonly imagePage?: boolean;
  readonly narration?: ReadonlyArray<{
    readonly src: string;
    readonly begin: number;
    readonly end?: number;
    readonly anchor?: string;
  }>;
};

type WorkerResult =
  | { readonly type: "password"; readonly incorrect: boolean }
  | ({ readonly type: "error" } & PreviewFailure)
  | {
      readonly type: "epub";
      readonly first: number;
      readonly rtl: boolean;
      readonly chapters: ReadonlyArray<{
        readonly title: string | undefined;
        readonly linear: boolean;
      }>;
      readonly contents: ReadonlyArray<{
        readonly index: number;
        readonly anchor?: string;
        readonly title: string;
      }>;
    }
  | {
      readonly type: "epub-page";
      readonly index: number;
      readonly result: RawEpubPage | PreviewFailure;
    }
  | {
      readonly type: "document";
      readonly navigation: "page" | "slide";
      readonly pages: ReadonlyArray<{ readonly title: string | undefined; readonly html: string }>;
    }
  | {
      readonly type: "ods";
      readonly sheets: ReadonlyArray<{
        readonly name: string | undefined;
        readonly rows: ReadonlyArray<ReadonlyArray<string>>;
        readonly truncated: boolean;
        readonly rowCount: number;
        readonly columns: number;
        readonly rowIndexes: ReadonlyArray<number> | undefined;
        readonly columnIndexes: ReadonlyArray<number> | undefined;
      }>;
    }
  | {
      readonly type: "sheet-page";
      readonly sheet: number;
      readonly index: number;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    }
  | { readonly type: "sheet-copy" }
  | { readonly type: "notebook" | "docx" | "xlsx" | "pptx" };

export const OfficePreviewProps = Schema.Struct({
  url: Schema.String,
  name: Schema.String,
  kind: OfficeKind,
  theme: Schema.Literals(["dark", "light"]),
});

const SheetPage = Schema.Struct({
  key: Schema.String,
  rows: Schema.Array(Schema.Array(Schema.String)),
});

const OfficePreviewModel = Schema.Struct({
  sizeBytes: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
  incorrectPassword: Schema.NullOr(Schema.Boolean),
  document: Schema.NullOr(DocumentResult),
  sheets: Schema.NullOr(Schema.Array(Sheet)),
  sheetPages: Schema.Array(SheetPage),
  book: Schema.NullOr(Book),
  chapter: Schema.NullOr(ChapterResult),
  location: EpubLocation,
  page: Schema.Number,
  rowPage: Schema.Number,
  zoom: Schema.Number,
  narration: Schema.Struct({
    chapter: Schema.Number,
    toggles: Schema.Number,
    playing: Schema.Boolean,
    failed: Schema.Boolean,
  }),
  /** A request for the worker, until its mount reports it posted. */
  request: Schema.NullOr(Schema.Struct({ seq: Schema.Number, body: WorkerRequest })),
  /** The last `seq` given to a request. */
  requestSeq: Schema.Number,
});
type OfficePreviewModel = typeof OfficePreviewModel.Type;

const OfficePreviewMessage = UiSchema.TaggedEnum({
  PostedWorkerRequest: { seq: Schema.Number },
  LoadedFile: { sizeBytes: Schema.Number },
  Failed: { message: Schema.String },
  RequestedPassword: { incorrect: Schema.Boolean },
  SubmittedPassword: { password: Schema.String },
  ReceivedDocument: { document: DocumentResult },
  ReceivedSheets: { sheets: Schema.Array(Sheet) },
  ReceivedSheetPage: SheetPage.fields,
  ReceivedBook: { book: Book },
  ReceivedChapter: { chapter: ChapterResult },
  PickedPage: { index: Schema.Number },
  PickedRowPage: { index: Schema.Number },
  Navigated: { location: EpubLocation },
  PickedContents: { value: Schema.String },
  ChangedZoom: { zoom: Schema.Number },
  ToggledNarration: {},
  ChangedNarration: { chapter: Schema.Number, playing: Schema.Boolean, failed: Schema.Boolean },
});
type OfficePreviewMessage = typeof OfficePreviewMessage.Type;

const sheetPageKey = (sheet: number, index: number) => `${sheet}:${index}`;

const fixedNull = <A>(value: A | undefined): A | null => (value === undefined ? null : value);

const normalizePage = (page: RawEpubPage) => ({
  html: page.html,
  title: fixedNull(page.title),
  styles: page.styles ?? [],
  htmlAttrs: page.htmlAttrs ?? "",
  bodyAttrs: page.bodyAttrs ?? "",
  fixed: page.fixed === undefined ? null : { width: page.fixed.width, height: page.fixed.height },
  imagePage: page.imagePage === true,
  narration: (page.narration ?? []).map((cue) => ({
    src: cue.src,
    begin: cue.begin,
    end: fixedNull(cue.end),
    anchor: fixedNull(cue.anchor),
  })),
});

interface WorkerArgs {
  readonly url: string;
  readonly kind: typeof OfficeKind.Type;
  readonly locale: string;
}

/** apps/web's ExtendedOfficeViewer effect: fetch, worker, 30 s timeout per open or unlock. */
function openOfficeWorker(args: WorkerArgs, emit: (message: OfficePreviewMessage) => void) {
  const m = messagesFor(args.locale);
  const controller = new AbortController();
  const worker = new Worker(
    new URL("../../../../web/src/components/files/officePreview.worker.ts", import.meta.url),
    { type: "module" },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    controller.abort();
    worker.terminate();
    clearTimeout(timer);
  };
  const fail = (message: string) => {
    if (!controller.signal.aborted) emit(OfficePreviewMessage.Failed({ message }));
    stop();
  };
  const startTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail(m(msg("This document took too long to preview. Open it in another app."))),
      30_000,
    );
  };
  startTimeout();
  worker.addEventListener("error", () =>
    fail(m(msg("Could not load the Office viewer. Close the file and try again."))),
  );
  worker.addEventListener("message", (event: MessageEvent<WorkerResult>) => {
    if (controller.signal.aborted) return;
    const result = event.data;
    if (result.type === "password") {
      clearTimeout(timer);
      emit(OfficePreviewMessage.RequestedPassword({ incorrect: result.incorrect }));
    } else if (result.type === "error") {
      fail(previewFailureText(m, result));
    } else if (result.type === "epub") {
      clearTimeout(timer);
      emit(
        OfficePreviewMessage.ReceivedBook({
          book: {
            first: result.first,
            rtl: result.rtl,
            chapters: result.chapters.map((chapter) => ({
              title: fixedNull(chapter.title),
              linear: chapter.linear,
            })),
            contents: result.contents.map((item) => ({
              index: item.index,
              anchor: fixedNull(item.anchor),
              title: item.title,
            })),
          },
        }),
      );
    } else if (result.type === "epub-page") {
      const page = "html" in result.result ? normalizePage(result.result) : null;
      emit(
        OfficePreviewMessage.ReceivedChapter({
          chapter: {
            index: result.index,
            page,
            error:
              page === null && "message" in result.result
                ? previewFailureText(m, result.result)
                : null,
          },
        }),
      );
    } else if (result.type === "document") {
      clearTimeout(timer);
      emit(
        OfficePreviewMessage.ReceivedDocument({
          document: {
            navigation: result.navigation,
            pages: result.pages.map((page) => ({ title: fixedNull(page.title), html: page.html })),
          },
        }),
      );
    } else if (result.type === "ods") {
      clearTimeout(timer);
      emit(
        OfficePreviewMessage.ReceivedSheets({
          sheets: result.sheets.map((sheet) => ({
            name: fixedNull(sheet.name),
            rows: sheet.rows,
            truncated: sheet.truncated,
            rowCount: sheet.rowCount,
            columns: sheet.columns,
            rowIndexes: fixedNull(sheet.rowIndexes),
            columnIndexes: fixedNull(sheet.columnIndexes),
          })),
        }),
      );
    } else if (result.type === "sheet-page") {
      emit(
        OfficePreviewMessage.ReceivedSheetPage({
          key: sheetPageKey(result.sheet, result.index),
          rows: result.rows,
        }),
      );
    }
  });
  void readPreviewBytes(
    args.url,
    OFFICE_PREVIEW_MAX_BYTES,
    m(msg("Preview limited to files under 50 MB.")),
    m,
    controller.signal,
  )
    .then((bytes) => {
      if (controller.signal.aborted) return;
      emit(OfficePreviewMessage.LoadedFile({ sizeBytes: bytes.byteLength }));
      worker.postMessage({ type: "open", kind: args.kind, bytes }, [bytes]);
    })
    .catch((cause: unknown) =>
      fail(previewErrorText(m, cause, m(msg("Could not read this file.")))),
    );
  return {
    post: (request: WorkerRequest) => {
      if (controller.signal.aborted) return;
      if (request.type === "unlock") startTimeout();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Worker takes no target origin.
      worker.postMessage(request);
    },
    close: stop,
  };
}

/** Owns the worker for one file: posts each new request and terminates it on unmount. */
const MountOfficeWorker = Mount.makeStream(
  "OfficeWorker",
  {
    args: {
      url: Schema.String,
      kind: OfficeKind,
      locale: Schema.String,
      /** Posted once per `seq`; one pending when the worker opens belonged to an earlier one. */
      request: Schema.NullOr(Schema.Struct({ seq: Schema.Number, body: WorkerRequest })),
    },
  },
  (_node: HTMLDivElement, initial, changes) =>
    Stream.callback<OfficePreviewMessage>((queue) =>
      Effect.gen(function* () {
        const worker = yield* Effect.acquireRelease(
          Effect.sync(() =>
            openOfficeWorker(initial, (message) => Queue.offerUnsafe(queue, message)),
          ),
          (opened) => Effect.sync(opened.close),
        );
        let postedSeq = initial.request?.seq ?? 0;
        if (initial.request !== null) {
          Queue.offerUnsafe(queue, OfficePreviewMessage.PostedWorkerRequest({ seq: postedSeq }));
        }
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            if (args.request === null || args.request.seq === postedSeq) return;
            postedSeq = args.request.seq;
            worker.post(args.request.body);
            Queue.offerUnsafe(queue, OfficePreviewMessage.PostedWorkerRequest({ seq: postedSeq }));
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

const send = (model: OfficePreviewModel, body: WorkerRequest) => ({
  request: { seq: model.requestSeq + 1, body },
  requestSeq: model.requestSeq + 1,
});

/** Requests a sheet's row page unless it is the first (sent with the sheet) or cached. */
const withRowPage = (model: OfficePreviewModel, sheet: number, index: number) =>
  index === 0 || model.sheetPages.some((page) => page.key === sheetPageKey(sheet, index))
    ? { page: sheet, rowPage: index }
    : { page: sheet, rowPage: index, ...send(model, { type: "sheet-page", sheet, index }) };

const chapterRequest = (model: OfficePreviewModel, location: EpubLocation) => ({
  location,
  ...(location.index === model.location.index && model.chapter?.index === location.index
    ? {}
    : {
        // Leaving a chapter stops its narration with its frame.
        narration: { ...model.narration, chapter: -1 },
        ...send(model, { type: "epub-page", index: location.index }),
      }),
});

const columnLabel = (index: number) => {
  let label = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26))
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  return label;
};

export const OfficePreview = Html.component({
  name: "OfficePreview",
  props: OfficePreviewProps,
  model: OfficePreviewModel,
  message: OfficePreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: ($) =>
    $.set({
      sizeBytes: null,
      error: null,
      incorrectPassword: null,
      document: null,
      sheets: null,
      sheetPages: [],
      book: null,
      chapter: null,
      location: { index: 0, anchor: null },
      page: 0,
      rowPage: 0,
      zoom: 1,
      narration: { chapter: -1, toggles: 0, playing: false, failed: false },
      request: null,
      requestSeq: 0,
    }),
  update: {
    PostedWorkerRequest: ($, { seq }) =>
      $.model.request?.seq === seq ? $.evolve({ request: null }) : $,
    LoadedFile: ($, { sizeBytes }) => $.evolve({ sizeBytes }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    RequestedPassword: ($, { incorrect }) => $.evolve({ incorrectPassword: incorrect }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({ incorrectPassword: null, ...send($.model, { type: "unlock", password }) }),
    ReceivedDocument: ($, { document }) => $.evolve({ document }),
    ReceivedSheets: ($, { sheets }) => $.evolve({ sheets }),
    ReceivedSheetPage: ($, page) =>
      $.evolve({
        sheetPages: (pages) =>
          [...pages.filter((item) => item.key !== page.key), page].slice(-SHEET_PAGE_CACHE),
      }),
    ReceivedBook: ($, { book }) => {
      const location = { index: book.first, anchor: null };
      return $.evolve({
        book,
        location,
        ...send($.model, { type: "epub-page", index: book.first }),
      });
    },
    ReceivedChapter: ($, { chapter }) => $.evolve({ chapter }),
    PickedPage: ($, { index }) =>
      $.model.sheets !== null
        ? $.evolve(withRowPage($.model, index, 0))
        : $.evolve({ page: index }),
    PickedRowPage: ($, { index }) => $.evolve(withRowPage($.model, $.model.page, index)),
    Navigated: ($, { location }) => $.evolve(chapterRequest($.model, location)),
    PickedContents: ($, { value }) => {
      const [index, anchor] = value.split("#", 2);
      return $.evolve(
        chapterRequest($.model, { index: Number(index), anchor: anchor ? anchor : null }),
      );
    },
    ChangedZoom: ($, { zoom }) => $.evolve({ zoom: Math.min(2, Math.max(0.5, zoom)) }),
    ToggledNarration: ($) =>
      $.evolve({ narration: (narration) => ({ ...narration, toggles: narration.toggles + 1 }) }),
    ChangedNarration: ($, { chapter, playing, failed }) =>
      $.evolve({ narration: (narration) => ({ ...narration, chapter, playing, failed }) }),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    const action = (
      label: string,
      disabled: boolean,
      onPress: OfficePreviewMessage,
      node: LucideIconNode,
    ) =>
      Button(h, { variant: "ghost", size: "icon-xs", disabled, onPress })
        .attr("aria-label", label)
        .attr("title", label)
        .children(icon(node));
    const sizeDetails =
      model.sizeBytes !== null
        ? ` · ${model.sizeBytes === 0 ? m(msg("0 bytes")) : formatAttachmentSize(model.sizeBytes, m)}`
        : "";
    const zoomBar = (details: string) =>
      h.div
        .key("zoom-bar")
        .class(
          "flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground",
        )
        .children(
          h.span
            .attr("role", "status")
            .class("min-w-0 flex-1 text-muted-foreground tabular-nums")
            .children(details),
          action(
            m(msg("Decrease reading size")),
            model.zoom <= 0.5,
            OfficePreviewMessage.ChangedZoom({ zoom: model.zoom - 0.25 }),
            Minus,
          ),
          h.span
            .class("min-w-10 text-center tabular-nums")
            .children(`${Math.round(model.zoom * 100)}%`),
          action(
            m(msg("Increase reading size")),
            model.zoom >= 2,
            OfficePreviewMessage.ChangedZoom({ zoom: model.zoom + 0.25 }),
            Plus,
          ),
          action(
            m(msg("Reset reading size")),
            model.zoom === 1,
            OfficePreviewMessage.ChangedZoom({ zoom: 1 }),
            RotateCcw,
          ),
        );

    const worker = h.div
      .key(`worker:${props.url}:${props.kind}`)
      .class("hidden")
      .onMount(
        MountOfficeWorker({
          url: props.url,
          kind: props.kind,
          locale,
          request: model.request,
        }),
      );

    const content = () => {
      if (model.error !== null) return NoPreview(h, m, model.error);
      if (model.incorrectPassword !== null)
        return PasswordPrompt(h, {
          key: "password",
          props: { incorrect: model.incorrectPassword },
          onEmit: (event) => OfficePreviewMessage.SubmittedPassword({ password: event.password }),
        });
      if (model.book !== null) return epubView(model.book);
      return pagedView();
    };

    const epubView = (book: Book) => {
      const index = model.location.index;
      const chapter = model.chapter?.index === index ? model.chapter : null;
      const chapterLabel = (i: number) =>
        book.chapters[i]?.title ??
        (i === index ? chapter?.page?.title : undefined) ??
        m(msg`Chapter ${{ number: String(i + 1) }}`);
      const named = new Set(book.contents.map((item) => item.index));
      const options = [
        ...book.contents,
        ...book.chapters.flatMap((_, i) =>
          named.has(i) ? [] : [{ index: i, anchor: null, title: chapterLabel(i) }],
        ),
      ].sort((a, b) => a.index - b.index);
      const optionValue = (option: EpubLocation) => `${option.index}#${option.anchor ?? ""}`;
      const selected = options.find(
        (option) => option.index === index && option.anchor === model.location.anchor,
      );
      const previous = book.chapters.findLastIndex((item, i) => i < index && item.linear);
      const next = book.chapters.findIndex((item, i) => i > index && item.linear);
      const narration =
        model.narration.chapter === index ? model.narration : { playing: false, failed: false };
      const navigate = (target: number) =>
        OfficePreviewMessage.Navigated({ location: { index: target, anchor: null } });
      return h.div.class("flex min-h-0 flex-1 flex-col").children(
        book.chapters.length > 1 || book.contents.length > 1
          ? h.div
              .attr("dir", book.rtl ? "rtl" : "ltr")
              .class(
                "flex min-h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs",
              )
              .children(
                action(
                  m(msg("Previous chapter")),
                  previous < 0,
                  navigate(previous),
                  book.rtl ? ChevronRight : ChevronLeft,
                ),
                h.div.class("min-w-0 flex-1").children(
                  NativeSelect(h, {
                    label: m(msg({ context: "noun, book chapter picker" })`Chapter`),
                    value: selected === undefined ? `${index}#` : optionValue(selected),
                    size: "compact",
                    options: [
                      ...(selected === undefined
                        ? [{ value: `${index}#`, label: chapterLabel(index) }]
                        : []),
                      ...options.map((option) => ({
                        value: optionValue(option),
                        label: option.title,
                      })),
                    ],
                    onChange: (value) => OfficePreviewMessage.PickedContents({ value }),
                  }),
                ),
                action(
                  m(msg("Next chapter")),
                  next < 0,
                  navigate(next),
                  book.rtl ? ChevronLeft : ChevronRight,
                ),
              )
          : null,
        zoomBar(
          `${m(
            msg`Chapter ${{ page: String(index + 1) }} of ${{ count: String(book.chapters.length) }}`,
          )}${model.sizeBytes ? ` · ${formatAttachmentSize(model.sizeBytes, m)}` : ""}`,
        ),
        chapter?.page && chapter.page.narration.length > 0
          ? h.div
              .key("narration")
              .class(
                "flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-1",
              )
              .children(
                Button(h, {
                  variant: "outline",
                  size: "sm-touch",
                  onPress: OfficePreviewMessage.ToggledNarration(),
                }).children(
                  icon(narration.playing ? Pause : Headphones),
                  narration.playing ? m(msg("Pause narration")) : m(msg("Read aloud")),
                ),
                narration.failed
                  ? h.span
                      .attr("role", "status")
                      .class("text-xs")
                      .children(m(msg("Could not play narration.")))
                  : null,
              )
          : null,
        chapter?.page
          ? h.div
              .key(`chapter:${index}`)
              .class("min-h-0 flex-1 overflow-auto")
              .onMount(
                MountEpubFrame({
                  page: chapter.page,
                  title: `${props.name}: ${chapterLabel(index)}`,
                  location: model.location,
                  zoom: model.zoom,
                  dark: props.theme === "dark",
                  narrate: model.narration.toggles,
                }).pipe(
                  Mount.map((event) =>
                    event._tag === "Navigated"
                      ? OfficePreviewMessage.Navigated({ location: event.location })
                      : OfficePreviewMessage.ChangedNarration({ chapter: index, ...event.state }),
                  ),
                ),
              )
          : chapter?.error
            ? h.div
                .attr("role", "alert")
                .class("flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center")
                .children(
                  h.p.class("text-sm font-medium").children(m(msg("No preview for this file"))),
                  h.p.class("max-w-sm text-xs text-muted-foreground").children(chapter.error),
                )
            : SurfaceLoading(h, m),
      );
    };

    const sheetTable = (sheet: Sheet) => {
      const pageCount = Math.max(1, Math.ceil(sheet.rowCount / PREVIEW_PAGE_ROWS));
      const rowPage = Math.min(model.rowPage, pageCount - 1);
      const rows =
        rowPage === 0
          ? sheet.rows
          : model.sheetPages.find((page) => page.key === sheetPageKey(model.page, rowPage))?.rows;
      const first = rowPage * PREVIEW_PAGE_ROWS;
      const numbers = new Intl.NumberFormat(locale);
      return [
        pageCount > 1
          ? h.div
              .key("row-pages")
              .class(
                "flex h-9 shrink-0 items-center justify-end gap-2 border-b border-border/60 px-3 text-xs text-muted-foreground",
              )
              .children(
                action(
                  m(msg("Previous rows")),
                  rowPage === 0,
                  OfficePreviewMessage.PickedRowPage({ index: rowPage - 1 }),
                  ChevronLeft,
                ),
                h.span
                  .attr("aria-live", "polite")
                  .class("tabular-nums")
                  .children(
                    m(
                      msg`${{ start: numbers.format(first + 1) }}–${{ end: numbers.format(Math.min(sheet.rowCount, first + PREVIEW_PAGE_ROWS)) }} of ${{ total: numbers.format(sheet.rowCount) }}`,
                    ),
                  ),
                action(
                  m(msg("Next rows")),
                  rowPage + 1 >= pageCount,
                  OfficePreviewMessage.PickedRowPage({ index: rowPage + 1 }),
                  ChevronRight,
                ),
              )
          : null,
        rows === undefined
          ? SurfaceLoading(h, m)
          : h.div
              .key(`sheet:${model.page}`)
              .attr("tabindex", "0")
              .class("min-h-0 flex-1 overflow-auto bg-background")
              .children(
                h.table
                  .attr(
                    "aria-label",
                    `${props.name}: ${sheet.name ?? m(msg`Sheet ${{ number: String(model.page + 1) }}`)}`,
                  )
                  .class("min-w-full border-separate border-spacing-0 text-xs")
                  .children(
                    h.thead.class("sticky top-0 z-10 bg-muted").children(
                      h.tr.children(
                        h.th.class(
                          "sticky left-0 w-14 border-r border-b border-border bg-background",
                        ),
                        Array.from({ length: sheet.columns }, (_, column) =>
                          h.th
                            .key(`c${column}`)
                            .attr("scope", "col")
                            .class(
                              "border-r border-b border-border/40 px-3 py-1.5 text-left font-medium whitespace-pre",
                            )
                            .children(columnLabel(sheet.columnIndexes?.[column] ?? column)),
                        ),
                      ),
                    ),
                    h.tbody.children(
                      rows.map((row, offset) =>
                        h.tr.key(`r${first + offset}`).children(
                          h.th
                            .attr("scope", "row")
                            .class(
                              "sticky left-0 w-14 border-r border-b border-border/40 bg-background px-2 text-right font-normal text-muted-foreground tabular-nums",
                            )
                            .children(
                              String((sheet.rowIndexes?.[first + offset] ?? first + offset) + 1),
                            ),
                          Array.from({ length: sheet.columns }, (_, column) =>
                            h.td
                              .key(`c${column}`)
                              .class(
                                "max-w-80 truncate border-r border-b border-border/40 px-3 py-1.5 whitespace-pre",
                              )
                              .children(row[column] ?? ""),
                          ),
                        ),
                      ),
                    ),
                  ),
              ),
      ];
    };

    const pagedView = () => {
      const sheets = model.sheets;
      const document = model.document;
      const count =
        sheets !== null
          ? sheets.length
          : document !== null && document.pages.length > 1
            ? document.pages.length
            : 0;
      const page = model.page;
      const sheet = sheets?.[page];
      const documentPage = document?.pages[page];
      const navigation = sheets !== null ? "sheet" : (document?.navigation ?? "slide");
      const documentCount = document?.pages.length ?? 0;
      const sheetName = (index: number) =>
        sheets?.[index]?.name ?? m(msg`Sheet ${{ number: String(index + 1) }}`);
      const pageTitle = (index: number) =>
        document?.pages[index]?.title ?? m(msg`Page ${{ number: String(index + 1) }}`);
      const documentDetails =
        navigation === "slide"
          ? m(
              msg`${plural({ count: documentCount }, { one: part`${{ count: documentCount }} slide`, other: part`${{ count: documentCount }} slides` })}`,
            )
          : m(
              msg`${plural({ count: documentCount }, { one: part`${{ count: documentCount }} page`, other: part`${{ count: documentCount }} pages` })}`,
            );
      const previousLabel =
        navigation === "sheet"
          ? m(msg("Previous sheet"))
          : navigation === "page"
            ? m(msg("Previous page"))
            : m(msg("Previous slide"));
      const nextLabel =
        navigation === "sheet"
          ? m(msg("Next sheet"))
          : navigation === "page"
            ? m(msg("Next page"))
            : m(msg("Next slide"));
      return h.div.class("flex min-h-0 flex-1 flex-col").children(
        count > 0
          ? h.div
              .key("pages")
              .class("flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs")
              .children(
                action(
                  previousLabel,
                  page === 0,
                  OfficePreviewMessage.PickedPage({ index: page - 1 }),
                  ChevronLeft,
                ),
                sheets !== null
                  ? h.div.class("min-w-0 flex-1").children(
                      NativeSelect(h, {
                        label: m(msg({ context: "noun, spreadsheet sheet picker" })`Sheet`),
                        value: String(page),
                        size: "compact",
                        options: sheets.map((item, index) => ({
                          value: String(index),
                          label: item.name ?? sheetName(index),
                        })),
                        onChange: (value) =>
                          OfficePreviewMessage.PickedPage({ index: Number(value) }),
                      }),
                    )
                  : h.span
                      .attr("aria-live", "polite")
                      .class("flex-1 text-center tabular-nums")
                      .children(
                        navigation === "slide"
                          ? m(
                              msg`Slide ${{ page: String(page + 1) }} of ${{ count: String(count) }}`,
                            )
                          : m(
                              msg`Page ${{ page: String(page + 1) }} of ${{ count: String(count) }}`,
                            ),
                      ),
                action(
                  nextLabel,
                  page + 1 === count,
                  OfficePreviewMessage.PickedPage({ index: page + 1 }),
                  ChevronRight,
                ),
              )
          : null,
        props.kind === "ods" && sheet
          ? h.div
              .key("sheet-status")
              .attr("role", "status")
              .class(
                "flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums",
              )
              .children(
                `${m(
                  msg`Sheet ${{ page: String(page + 1) }} of ${{ count: String(count) }}`,
                )} · ${m(
                  msg`${plural({ count: sheet.rowCount }, { one: part`${{ formatted: sheet.rowCount.toLocaleString() }} row`, other: part`${{ formatted: sheet.rowCount.toLocaleString() }} rows` })}`,
                )} · ${m(
                  msg`${plural({ count: sheet.columns }, { one: part`${{ formatted: sheet.columns.toLocaleString() }} column`, other: part`${{ formatted: sheet.columns.toLocaleString() }} columns` })}`,
                )}${sizeDetails}`,
              )
          : null,
        documentPage
          ? [
              SurfaceNotice(
                h,
                m(
                  msg("Text and images. Layout and embedded objects may differ from the original."),
                ),
              ).key("document-notice"),
              zoomBar(`${documentDetails}${sizeDetails}`),
              h.iframe
                .key("document-frame")
                .class("min-h-0 flex-1 border-0")
                .onMount(
                  MountDocumentFrame({
                    html: documentPage.html,
                    title: `${props.name}: ${pageTitle(page)}`,
                    theme: props.theme,
                    zoom: model.zoom,
                  }),
                ),
            ]
          : sheet
            ? [
                SurfaceNotice(h, sheetNotice(m, props.kind, sheet)).key("sheet-notice"),
                ...(sheet.rowCount === 0
                  ? [
                      h.p
                        .key("sheet-empty")
                        .class("p-6 text-xs text-muted-foreground")
                        .children(m(msg("This sheet is empty."))),
                    ]
                  : sheetTable(sheet)),
              ]
            : SurfaceLoading(h, m),
      );
    };

    return h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden").children(worker, content());
  },
});

const sheetNotice = (m: M, kind: typeof OfficeKind.Type, sheet: Sheet) =>
  sheet.truncated
    ? kind === "ods"
      ? m(
          msg(
            "Cell values only. Charts, images, and formatting are not shown. Limited to 500 rows and 50 columns.",
          ),
        )
      : m(
          msg(
            "Cell values only. Charts, images, and formatting are not shown. Preview limited to 250,000 rows, 1,024 columns, and bounded cell text.",
          ),
        )
    : m(msg("Cell values only. Charts, images, and formatting are not shown."));
