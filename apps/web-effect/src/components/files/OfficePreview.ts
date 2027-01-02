import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { toTsv } from "@betteroffice/xlsx/headless";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { selectedTableCells } from "@t3tools/client-runtime/table-cell-selection";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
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
  isDownloadTooLarge,
  NoPreview,
  PasswordPrompt,
  PreviewFailure,
  previewFailureText,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";
import {
  makePreviewWorkerHost,
  PreviewError,
  type PreviewWorkerHost,
  readPreviewBytes,
} from "./previewWorker.ts";

// apps/web's ExtendedOfficeViewer: OpenDocument, RTF and EPUB through apps/web's own worker.

/** apps/web's officePreviewDownloadLimit: rich text is parsed whole, so it reads less. */
const officeDownloadLimit = (kind: typeof OfficeKind.Type, allowLargeFile: boolean) =>
  allowLargeFile ? Infinity : kind === "rtf" ? 8 * 1024 * 1024 : 50 * 1024 * 1024;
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
  /** Visible row and column offsets of signed numeric values. */
  signedNumberColumns: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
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
        readonly signedNumberColumns: Readonly<Record<number, ReadonlyArray<number>>>;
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
  /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
  isLocalFile: Schema.optional(Schema.Boolean),
});

const SheetPage = Schema.Struct({
  key: Schema.String,
  rows: Schema.Array(Schema.Array(Schema.String)),
});

const OfficePreviewModel = Schema.Struct({
  sizeBytes: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.String),
  /** The download passed the preview's limit; Load anyway reads it whole. */
  tooLarge: Schema.NullOr(Schema.Struct({ sizeBytes: Schema.optional(Schema.Number) })),
  allowLargeFile: Schema.Boolean,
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
});
type OfficePreviewModel = typeof OfficePreviewModel.Type;

export const OfficePreviewMessage = UiSchema.TaggedEnum({
  LoadedFile: { sizeBytes: Schema.Number },
  Failed: { failure: PreviewFailure },
  PressedLoadAnyway: {},
  RequestedPassword: { incorrect: Schema.Boolean },
  SubmittedPassword: { password: Schema.String },
  ReceivedDocument: { document: DocumentResult },
  ReceivedSheets: { sheets: Schema.Array(Sheet) },
  ReceivedSheetPage: SheetPage.fields,
  ReceivedBook: { book: Book },
  ReceivedChapter: {
    index: Schema.Number,
    page: Schema.NullOr(EpubPage),
    failure: Schema.NullOr(PreviewFailure),
  },
  PickedPage: { index: Schema.Number },
  PickedRowPage: { index: Schema.Number },
  Navigated: { location: EpubLocation },
  PressedChapter: { index: Schema.Number },
  PickedContents: { value: Schema.String },
  /** `limit` is the zoom at which the pressed button disables itself. */
  ChangedZoom: { zoom: Schema.Number, limit: Schema.Number },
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

type OpenRequest = {
  readonly type: "open";
  readonly kind: typeof OfficeKind.Type;
  readonly bytes: ArrayBuffer;
};

const TIMEOUT_CODE = "office-timeout";
const VIEWER_CODE = "office-viewer";

/** apps/web's ExtendedOfficeViewer worker, for one preview instance. */
export class OfficeWorker extends Context.Service<
  OfficeWorker,
  PreviewWorkerHost<WorkerRequest | OpenRequest, WorkerResult>
>()("@t3tools/web-effect/components/files/OfficePreview/OfficeWorker") {
  static readonly layer = Layer.effect(
    OfficeWorker,
    makePreviewWorkerHost<WorkerRequest | OpenRequest, WorkerResult>({
      url: new URL("../../../../web/src/components/files/officePreview.worker.ts", import.meta.url),
      viewerCode: VIEWER_CODE,
      timeoutCode: TIMEOUT_CODE,
    }),
  );
}

const failed = (error: PreviewError) =>
  OfficePreviewMessage.Failed({
    failure:
      error.code === undefined
        ? { message: error.message }
        : {
            code: error.code,
            message: error.message,
            ...(error.sizeBytes === undefined ? {} : { sizeBytes: error.sizeBytes }),
          },
  });

/** A worker reply as the message it is; an unsolicited one says nothing. */
const replyMessage = (result: WorkerResult): OfficePreviewMessage | Component.Noop => {
  switch (result.type) {
    case "password":
      return OfficePreviewMessage.RequestedPassword({ incorrect: result.incorrect });
    case "error": {
      const { type: _type, ...failure } = result;
      return OfficePreviewMessage.Failed({ failure });
    }
    case "epub":
      return OfficePreviewMessage.ReceivedBook({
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
      });
    case "epub-page": {
      const page = "html" in result.result ? normalizePage(result.result) : null;
      return OfficePreviewMessage.ReceivedChapter({
        index: result.index,
        page,
        failure: page === null && "message" in result.result ? result.result : null,
      });
    }
    case "document":
      return OfficePreviewMessage.ReceivedDocument({
        document: {
          navigation: result.navigation,
          pages: result.pages.map((page) => ({ title: fixedNull(page.title), html: page.html })),
        },
      });
    case "ods":
      return OfficePreviewMessage.ReceivedSheets({
        sheets: result.sheets.map((sheet) => ({
          name: fixedNull(sheet.name),
          rows: sheet.rows,
          truncated: sheet.truncated,
          rowCount: sheet.rowCount,
          columns: sheet.columns,
          rowIndexes: fixedNull(sheet.rowIndexes),
          columnIndexes: fixedNull(sheet.columnIndexes),
          signedNumberColumns: sheet.signedNumberColumns,
        })),
      });
    case "sheet-page":
      return OfficePreviewMessage.ReceivedSheetPage({
        key: sheetPageKey(result.sheet, result.index),
        rows: result.rows,
      });
    default:
      return Component.noop;
  }
};

/** apps/web VirtualTablePreview: selected cells of the shown rows copy as rows and columns. */
const MountSheetCopy = Mount.make(
  "OfficeSheetCopy",
  {
    args: {
      columns: Schema.Number,
      first: Schema.Number,
      rows: Schema.Array(Schema.Array(Schema.String)),
      signedNumberColumns: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
    },
  },
  (node: HTMLTableElement, initial, changes) => {
    let sheet = initial;
    const copy = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !event.clipboardData) return;
      const selection = node.ownerDocument.getSelection();
      if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
      const cells = selectedTableCells(node, selection.getRangeAt(0), {
        columns: sheet.columns,
        header: undefined,
        rowAt: (index) => sheet.rows[index - sheet.first],
        signedNumberColumns: sheet.signedNumberColumns,
      });
      if (cells === undefined) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", toTsv(cells));
    };
    return Effect.acquireRelease(
      Effect.sync(() => node.addEventListener("copy", copy)),
      () => Effect.sync(() => node.removeEventListener("copy", copy)),
    ).pipe(
      Effect.andThen(
        Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            sheet = args;
          }),
        ),
      ),
      Effect.andThen(Effect.never),
    );
  },
);

/** The answer to opening or unlocking the file: what it holds, a password ask, or an error. */
const opens = (result: WorkerResult) =>
  result.type === "password" ||
  result.type === "error" ||
  result.type === "epub" ||
  result.type === "document" ||
  result.type === "ods";

/** Downloads the file into a fresh worker and reports what it holds; 30 s, as apps/web's. */
export class OpenOffice extends Command.Service<OpenOffice>()("t3/files/OpenOffice", {
  args: { url: Schema.String, kind: OfficeKind, allowLargeFile: Schema.Boolean },
  success: Schema.Union([OfficePreviewMessage, Component.Noop]),
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worker = yield* OfficeWorker;
      const http = yield* HttpClient.HttpClient;
      return ({ url, kind, allowLargeFile }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* worker.start;
            const bytes = yield* readPreviewBytes(
              url,
              officeDownloadLimit(kind, allowLargeFile),
            ).pipe(Effect.provideService(HttpClient.HttpClient, http));
            const opened = worker
              .ask(
                { type: "open", kind, bytes },
                { answers: opens, timeout: "30 seconds", transfer: [bytes] },
              )
              .pipe(Effect.map(replyMessage));
            return Stream.concat(
              Stream.succeed(OfficePreviewMessage.LoadedFile({ sizeBytes: bytes.byteLength })),
              Stream.fromEffect(opened),
            );
          }),
        ).pipe(Stream.catch((error) => Stream.succeed(failed(error))));
    }),
  );
}

/**
 * A request of the open file. The worker renders only the newest chapter it was asked for, so
 * a newer request of the same kind replaces a waiting one.
 */
export class AskOffice extends Command.Service<AskOffice>()("t3/files/AskOffice", {
  args: { kind: Schema.Literals(["unlock", "epub-page", "sheet-page"]), request: WorkerRequest },
  success: Schema.Union([OfficePreviewMessage, Component.Noop]),
  mode: "switch",
  group: ["kind"],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worker = yield* OfficeWorker;
      return ({ request }) => {
        const answers = (result: WorkerResult) =>
          result.type === "error" ||
          (request.type === "unlock"
            ? opens(result)
            : request.type === "epub-page"
              ? result.type === "epub-page" && result.index === request.index
              : result.type === "sheet-page" &&
                result.sheet === request.sheet &&
                result.index === request.index);
        return worker
          .ask(request, {
            answers,
            // apps/web times out an unlock as it does the open; pages wait.
            ...(request.type === "unlock" ? { timeout: "30 seconds" } : {}),
          })
          .pipe(
            Effect.map(replyMessage),
            Effect.catch((error) => Effect.succeed(failed(error))),
          );
      };
    }),
  );
}

const ask = (request: WorkerRequest) => AskOffice.make({ kind: request.type, request });

/** Requests a sheet's row page unless it is the first (sent with the sheet) or cached. */
const withRowPage = (model: OfficePreviewModel, sheet: number, index: number) => ({
  model: { page: sheet, rowPage: index },
  commands:
    index === 0 || model.sheetPages.some((page) => page.key === sheetPageKey(sheet, index))
      ? []
      : [ask({ type: "sheet-page", sheet, index })],
});

const chapterRequest = (model: OfficePreviewModel, location: EpubLocation) =>
  location.index === model.location.index && model.chapter?.index === location.index
    ? { model: { location }, commands: [] }
    : {
        // Leaving a chapter stops its narration with its frame.
        model: { location, narration: { ...model.narration, chapter: -1 } },
        commands: [ask({ type: "epub-page", index: location.index })],
      };

/** A contents link with an anchor still marks its chapter when the reader is elsewhere in it. */
export const selectedContentsOption = <A extends EpubLocation>(
  options: ReadonlyArray<A>,
  location: EpubLocation,
) =>
  options.find((option) => option.index === location.index && option.anchor === location.anchor) ??
  options.find((option) => option.index === location.index);

const columnLabel = (index: number) => {
  let label = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26))
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  return label;
};

const ReaderRef = Html.ref("OfficePreview.reader", "div");

/** A button that disables itself when pressed would drop keyboard focus out of the reader. */
const focusReader = HtmlCommand.focus(ReaderRef, () => Component.noop, { preventScroll: true });

export const OfficePreviewNoDeps = Html.component({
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
      tooLarge: null,
      allowLargeFile: $.props.isLocalFile === true,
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
    }).run(
      OpenOffice.make({
        url: $.props.url,
        kind: $.props.kind,
        allowLargeFile: $.props.isLocalFile === true,
      }),
    ),
  update: {
    LoadedFile: ($, { sizeBytes }) => $.evolve({ sizeBytes }),
    Failed: ($, { failure }) =>
      $.evolve({
        error: previewFailureText(messagesFor($.reads.i18n.locale), failure),
        tooLarge: isDownloadTooLarge(failure)
          ? failure.sizeBytes === undefined
            ? {}
            : { sizeBytes: failure.sizeBytes }
          : null,
      }),
    PressedLoadAnyway: ($) =>
      $.evolve({ error: null, tooLarge: null, allowLargeFile: true }).run(
        OpenOffice.make({ url: $.props.url, kind: $.props.kind, allowLargeFile: true }),
      ),
    RequestedPassword: ($, { incorrect }) => $.evolve({ incorrectPassword: incorrect }),
    SubmittedPassword: ($, { password }) =>
      $.evolve({ incorrectPassword: null }).run(ask({ type: "unlock", password })),
    ReceivedDocument: ($, { document }) => $.evolve({ document }),
    ReceivedSheets: ($, { sheets }) => $.evolve({ sheets }),
    ReceivedSheetPage: ($, page) =>
      $.evolve({
        sheetPages: (pages) =>
          [...pages.filter((item) => item.key !== page.key), page].slice(-SHEET_PAGE_CACHE),
      }),
    ReceivedBook: ($, { book }) => {
      const location = { index: book.first, anchor: null };
      return $.evolve({ book, location }).run(ask({ type: "epub-page", index: book.first }));
    },
    ReceivedChapter: ($, { index, page, failure }) =>
      $.evolve({
        chapter: {
          index,
          page,
          error:
            failure === null ? null : previewFailureText(messagesFor($.reads.i18n.locale), failure),
        },
      }),
    PickedPage: ($, { index }) => {
      if ($.model.sheets === null) return $.evolve({ page: index });
      const next = withRowPage($.model, index, 0);
      return $.evolve(next.model).run(...next.commands);
    },
    PickedRowPage: ($, { index }) => {
      const next = withRowPage($.model, $.model.page, index);
      return $.evolve(next.model).run(...next.commands);
    },
    Navigated: ($, { location }) => {
      const next = chapterRequest($.model, location);
      return $.evolve(next.model).run(...next.commands);
    },
    PressedChapter: ($, { index }) => {
      const next = chapterRequest($.model, { index, anchor: null });
      const forward = index > $.model.location.index;
      const atLimit = !($.model.book?.chapters ?? []).some(
        (chapter, i) => chapter.linear && (forward ? i > index : i < index),
      );
      return $.evolve(next.model).run(...next.commands, ...(atLimit ? [focusReader] : []));
    },
    PickedContents: ($, { value }) => {
      const [index, anchor] = value.split("#", 2);
      const next = chapterRequest($.model, {
        index: Number(index),
        anchor: anchor ? anchor : null,
      });
      return $.evolve(next.model).run(...next.commands);
    },
    ChangedZoom: ($, { zoom, limit }) => {
      const next = Math.min(2, Math.max(0.5, zoom));
      return $.evolve({ zoom: next }).run(
        ...($.model.book !== null && next === limit ? [focusReader] : []),
      );
    },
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
        ? ` · ${model.sizeBytes === 0 ? m(msg("0 bytes")) : formatAttachmentSize(model.sizeBytes, m, locale)}`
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
            OfficePreviewMessage.ChangedZoom({ zoom: model.zoom - 0.25, limit: 0.5 }),
            Minus,
          ),
          h.span
            .class("min-w-10 text-center tabular-nums")
            .children(`${Math.round(model.zoom * 100)}%`),
          action(
            m(msg("Increase reading size")),
            model.zoom >= 2,
            OfficePreviewMessage.ChangedZoom({ zoom: model.zoom + 0.25, limit: 2 }),
            Plus,
          ),
          action(
            m(msg("Reset reading size")),
            model.zoom === 1,
            OfficePreviewMessage.ChangedZoom({ zoom: 1, limit: 1 }),
            RotateCcw,
          ),
        );

    const content = () => {
      if (model.error !== null && model.tooLarge !== null)
        return SurfaceFailure(
          h,
          m,
          model.error,
          undefined,
          model.allowLargeFile
            ? undefined
            : {
                onPress: OfficePreviewMessage.PressedLoadAnyway(),
                sizeBytes: model.tooLarge.sizeBytes,
                src: props.url,
              },
        );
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
      const selected = selectedContentsOption(options, model.location);
      const title = selected?.title;
      const previous = book.chapters.findLastIndex((item, i) => i < index && item.linear);
      const next = book.chapters.findIndex((item, i) => i > index && item.linear);
      const narration =
        model.narration.chapter === index ? model.narration : { playing: false, failed: false };
      const navigate = (target: number) => OfficePreviewMessage.PressedChapter({ index: target });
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
                    dir: title && hasRightToLeftLetter(title) ? textDirection(title) : undefined,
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
          )}${model.sizeBytes ? ` · ${formatAttachmentSize(model.sizeBytes, m, locale)}` : ""}`,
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
        h.div
          .key("reader")
          .ref(ReaderRef)
          .attr("role", "region")
          .attr("aria-label", props.name)
          .attr("tabindex", "-1")
          .class(
            "flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )
          .children(
            chapter?.page
              ? h.div
                  .key(`chapter:${index}`)
                  .class("scrollbar-gutter-both min-h-0 flex-1 overflow-auto")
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
                          : OfficePreviewMessage.ChangedNarration({
                              chapter: index,
                              ...event.state,
                            }),
                      ),
                    ),
                  )
              : chapter?.error
                ? h.div
                    .attr("role", "alert")
                    .class(
                      "flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center",
                    )
                    .children(
                      h.p.class("text-sm font-medium").children(m(msg("No preview for this file"))),
                      h.p.class("max-w-sm text-xs text-muted-foreground").children(chapter.error),
                    )
                : SurfaceLoading(h, m),
          ),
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
              .attr("aria-keyshortcuts", "Space Shift+Space")
              .class("min-h-0 flex-1 overflow-auto bg-background")
              .children(
                h.table
                  .attr(
                    "aria-label",
                    `${props.name}: ${sheet.name ?? m(msg`Sheet ${{ number: String(model.page + 1) }}`)}`,
                  )
                  .class("min-w-full border-separate border-spacing-0 text-xs")
                  .onMount(
                    MountSheetCopy({
                      columns: sheet.columns,
                      first,
                      rows,
                      signedNumberColumns: sheet.signedNumberColumns,
                    }),
                  )
                  .children(
                    h.thead.class("sticky top-0 z-10 bg-muted").children(
                      h.tr.attr("role", "row").children(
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
                        h.tr
                          .key(`r${first + offset}`)
                          .attr("role", "row")
                          .attr("data-preview-row", String(first + offset))
                          .children(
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
                                .attr("aria-colindex", String(column + 1))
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
                        dir: textDirection(sheetName(page)),
                        options: sheets.map((item, index) => ({
                          value: String(index),
                          label: item.name ?? sheetName(index),
                          dir: textDirection(item.name ?? sheetName(index)),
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
                  msg`${plural({ count: sheet.rowCount }, { one: part`${{ formatted: sheet.rowCount.toLocaleString(locale) }} row`, other: part`${{ formatted: sheet.rowCount.toLocaleString(locale) }} rows` })}`,
                )} · ${m(
                  msg`${plural({ count: sheet.columns }, { one: part`${{ formatted: sheet.columns.toLocaleString(locale) }} column`, other: part`${{ formatted: sheet.columns.toLocaleString(locale) }} columns` })}`,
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
                        .children(
                          sheet.truncated
                            ? m(msg("This sheet has values beyond the previewed columns."))
                            : m(msg("This sheet is empty.")),
                        ),
                    ]
                  : sheetTable(sheet)),
              ]
            : SurfaceLoading(h, m),
      );
    };

    return h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden").children(content());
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

export const OfficePreview = OfficePreviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(OpenOffice.layer, AskOffice.layer).pipe(
      Layer.provideMerge(OfficeWorker.layer),
      Layer.provide(FetchHttpClient.layer),
    ),
    { local: true },
  ),
);
