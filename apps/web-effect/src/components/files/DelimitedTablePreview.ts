import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { toTsv } from "@betteroffice/xlsx/headless";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { selectedTableCells } from "@t3tools/client-runtime/table-cell-selection";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { Spinner, Toast } from "../../ui/index.ts";
import {
  PreviewFailure,
  previewFailureText,
  isDownloadTooLarge,
  SurfaceFailure,
  SurfaceLoading,
  SurfaceNotice,
} from "./previewShared.ts";
import {
  BASE_ROW_HEIGHT,
  type CachedRowHeight,
  MAX_CACHED_ROW_HEIGHTS,
  MAX_SYNC_SCAN_CHARS,
  measureRowsFullHeight,
  PROBE_CLASS_NAME,
  sameRowCells,
} from "./tableRowHeights.ts";
import { CopyNotice, copyNoticeToast, wholeFileCopy } from "./wholeFileCopy.ts";

// apps/web's DelimitedTablePreview: a CSV or TSV through its large text worker, drawn as
// VirtualTablePreview's table (wrapping cells, sticky header, numbered rows, striped).
// The worker indexes the file off the main thread and sends 32-row pages; the mount reads the
// scroll position and hands the view the rows to draw, then places them.

export const PREVIEW_PAGE_ROWS = 32;
const ROW_HEIGHT = 29;
/** px-2 padding plus ~8 px per text-xs digit; 56 px holds five digits. */
export const rowHeaderWidth = (count: number) => Math.max(56, 16 + 8 * String(count).length);
// Taller spacers stop laying out, so a longer file maps its rows onto this scroll range.
const MAX_SCROLL_HEIGHT = 8_000_000;
const MAX_CACHED_PAGES = 12;
// Columns drawn before the mount reports which are in view.
const INITIAL_COLUMNS = 16;
// apps/web measures natural column widths from the header and the first rows of narrow tables.
const MEASURED_MAX_COLUMNS = 30;
const MEASURED_ROWS = 19;

export const TextMeta = Schema.Struct({
  count: Schema.Number,
  columns: Schema.Number,
  columnsTruncated: Schema.Boolean,
  complete: Schema.Boolean,
  sizeBytes: Schema.optional(Schema.Number),
});
export type TextMeta = typeof TextMeta.Type;

export type TextPreviewResult =
  | ({ readonly type: "meta" } & TextMeta)
  | { readonly type: "page"; readonly index: number; readonly rows: string[][] }
  | { readonly type: "copy"; readonly text: string }
  | ({ readonly type: "error"; readonly operation: "open" | "page" | "copy" } & PreviewFailure);

export const failureText = (m: M, failure: PreviewFailure) =>
  failure.code === "text-viewer-failed"
    ? m(msg("Could not load the text viewer. Close the file and try again."))
    : previewFailureText(m, failure);

/** apps/web LargeTextViewer's status line: counts appear once indexing ends. */
export const metaText = (m: M, meta: TextMeta, table: boolean) => {
  if (!meta.complete) return "";
  const countFormat = new Intl.NumberFormat(localeOf(m));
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
  if (meta.sizeBytes === undefined) return counts;
  return `${counts} · ${meta.sizeBytes === 0 ? m(msg("0 bytes")) : formatAttachmentSize(meta.sizeBytes, m, localeOf(m))}`;
};

/** apps/web's spreadsheet column names: A … Z, AA … */
const columnLabel = (index: number): string => {
  let label = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26))
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  return label;
};

const RowHeight = Schema.Struct({ index: Schema.Number, height: Schema.Number });
type RowHeight = typeof RowHeight.Type;

const sameRowHeights = (a: ReadonlyArray<RowHeight>, b: ReadonlyArray<RowHeight>) =>
  a.length === b.length &&
  a.every((entry, at) => entry.index === b[at]!.index && entry.height === b[at]!.height);

export type TableEvent =
  | CopyNotice
  | { readonly _tag: "meta"; readonly meta: TextMeta }
  | { readonly _tag: "failed"; readonly failure: PreviewFailure }
  | { readonly _tag: "sized"; readonly sizes: ReadonlyArray<number> }
  /** Rows taller than a step because of a cell in a column out of view; the rest are omitted. */
  | { readonly _tag: "rowHeights"; readonly heights: ReadonlyArray<RowHeight> }
  /** The columns in view, `[first, end)`: wide tables draw only those, as apps/web does. */
  | { readonly _tag: "scrolledColumns"; readonly first: number; readonly end: number }
  | {
      readonly _tag: "rows";
      readonly header: ReadonlyArray<string> | null;
      /** The source row of `rows[0]`; row 0 is the header. */
      readonly start: number;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    };

const sameNumbers = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) =>
  a.length === b.length && a.every((value, index) => Math.abs(value - b[index]!) < 0.5);

/**
 * apps/web VirtualTablePreview's geometry: each row takes one 29 px step of a scroll track capped
 * at 8M px. The rows from the scrolled-to one are drawn under the header; once the last screen is
 * reached the rest are left in place and scroll natively, so rows taller than a step all show.
 */
const geometry = (node: HTMLElement, header: HTMLElement | null, meta: TextMeta) => {
  const count = Math.max(0, meta.count - 1);
  const viewport = Math.max(0, node.clientHeight - (header?.offsetHeight ?? ROW_HEIGHT));
  const height = Math.min(MAX_SCROLL_HEIGHT, count * ROW_HEIGHT);
  const maxFirst = Math.max(0, count - Math.floor(viewport / ROW_HEIGHT));
  const scale = Math.max(1, height - viewport) / Math.max(1, maxFirst * ROW_HEIGHT);
  const position = node.scrollTop / scale / ROW_HEIGHT;
  const first = Math.min(maxFirst, Math.floor(position));
  const tail = first === maxFirst;
  const end = tail ? count : Math.min(count, first + Math.ceil(viewport / ROW_HEIGHT) + 1);
  return { count, height, maxFirst, scale, position, first, tail, end };
};

export /** apps/web VirtualTablePreview's column window: one column of slack on each side. */
const visibleColumns = (
  sizes: ReadonlyArray<number>,
  columns: number,
  left: number,
  width: number,
  rowHeader: number,
) => {
  if (sizes.length < columns) return { first: 0, end: Math.min(columns, INITIAL_COLUMNS) };
  let offset = 0;
  let first = 0;
  let end = columns;
  for (let column = 0; column < columns; column += 1) {
    const next = offset + sizes[column]!;
    if (next <= left - rowHeader) first = column + 1;
    if (offset >= left + width - rowHeader) {
      end = column + 1;
      break;
    }
    offset = next;
  }
  return { first: Math.max(0, first - 1), end: Math.min(columns, end) };
};

export const MountDelimitedTable = Mount.makeStream(
  "DelimitedTable",
  {
    args: {
      url: Schema.String,
      text: Schema.NullOr(Schema.String),
      sizeBytes: Schema.Number,
      delimiter: Schema.Literals([",", "\t"]),
      allowLargeFile: Schema.Boolean,
    },
  },
  (node: HTMLDivElement, args) =>
    Stream.callback<TableEvent>((queue) =>
      Effect.gen(function* () {
        if (typeof Worker === "undefined") return;
        const worker = new Worker(
          new URL("../../../../web/src/components/files/largeText.worker.ts", import.meta.url),
          { type: "module" },
        );
        const pages = new Map<number, ReadonlyArray<ReadonlyArray<string>>>();
        const pending = new Set<number>();
        let meta: TextMeta | null = null;
        let frame = 0;
        let shown = { first: -1, end: -1, stamp: -1 };
        let shownColumns = { first: 0, end: INITIAL_COLUMNS };
        let stamp = 0;
        let sizes: ReadonlyArray<number> = [];
        let measuredFor = -1;
        let heights: ReadonlyArray<RowHeight> = [];
        let heightCache = { key: "", entries: new Map<number, CachedRowHeight>() };
        const probe = document.createElement("div");
        probe.setAttribute("aria-hidden", "true");
        probe.className = PROBE_CLASS_NAME;

        const part = (name: string) => node.querySelector<HTMLElement>(`[data-table-${name}]`);
        const rowAt = (index: number) =>
          pages.get(Math.floor(index / PREVIEW_PAGE_ROWS))?.[index % PREVIEW_PAGE_ROWS];
        const request = (page: number) => {
          if (pages.has(page) || pending.has(page)) return;
          pending.add(page);
          worker.postMessage({ type: "page", index: page }, []);
        };

        const measure = (
          columns: number,
          width: number,
          rowHeader: number,
        ): ReadonlyArray<number> => {
          const fallback = Math.max(
            128,
            Math.min(320, (width - rowHeader) / Math.max(1, Math.min(columns, 6))),
          );
          const header = rowAt(0);
          if (header === undefined || columns > MEASURED_MAX_COLUMNS) {
            return Array.from({ length: columns }, () => fallback);
          }
          const table = document.createElement("table");
          table.setAttribute("aria-hidden", "true");
          table.className = "invisible absolute top-0 border-separate border-spacing-0 text-xs";
          table.style.width = `${Math.max(width - rowHeader, columns * 128)}px`;
          const head = table.createTHead().insertRow();
          for (let column = 0; column < columns; column += 1) {
            const cell = document.createElement("th");
            cell.className =
              "min-w-32 max-w-80 border-b px-3 py-1.5 text-left font-medium whitespace-nowrap";
            cell.textContent = header[column] ?? "";
            head.append(cell);
          }
          const body = table.createTBody();
          for (let index = 1; index <= MEASURED_ROWS; index += 1) {
            const cells = rowAt(index);
            if (cells === undefined) break;
            const row = body.insertRow();
            for (const text of cells.slice(0, columns)) {
              const cell = row.insertCell();
              cell.className =
                "max-w-80 border-b px-3 py-1.5 whitespace-pre-wrap break-words tabular-nums";
              cell.textContent = text;
            }
          }
          node.append(table);
          const widths = Array.from(
            table.tHead?.rows[0]?.cells ?? [],
            (cell) => cell.getBoundingClientRect().width,
          );
          table.remove();
          return widths.length === columns ? widths : widths.concat(fallback).slice(0, columns);
        };

        // Places the rows the view drew: the scrolled-to row's fraction goes above the header.
        const place = () => {
          const layer = part("layer");
          const spacer = part("spacer");
          if (meta === null || layer === null || spacer === null) return;
          const at = geometry(node, part("header"), meta);
          spacer.style.height = `${at.height}px`;
          const row = layer.querySelector<HTMLElement>(`[data-preview-row="${at.first + 1}"]`);
          layer.style.top = at.tail
            ? `${at.maxFirst * at.scale * ROW_HEIGHT}px`
            : `${node.scrollTop - (at.position - at.first) * (row?.offsetHeight ?? ROW_HEIGHT)}px`;
        };

        /**
         * apps/web's full-row heights: while columns are windowed out (the table is wider than the
         * view), every drawn row is measured across all its columns, and those taller than a step
         * go to the view as min-heights. Returns whether rows were left for the next frame.
         */
        const measureRowHeights = (first: number, end: number, columns: number) => {
          const overflowing =
            sizes.length >= columns &&
            sizes.reduce((sum, size) => sum + size, rowHeaderWidth(meta?.count ?? 0)) >
              node.clientWidth;
          let next: ReadonlyArray<RowHeight> = [];
          let remaining = false;
          if (overflowing) {
            if (probe.parentNode !== node) node.append(probe);
            const style = getComputedStyle(probe);
            const key = `${sizes.join(",")}|${style.font}`;
            if (heightCache.key !== key) heightCache = { key, entries: new Map() };
            const cache = heightCache.entries;
            const mounted: Array<number> = [];
            const uncached: Array<{ index: number; row: ReadonlyArray<string> }> = [];
            for (let index = first; index <= end; index += 1) {
              const row = rowAt(index);
              if (row === undefined) continue;
              mounted.push(index);
              const cached = cache.get(index);
              if (cached !== undefined && (cached.row === row || sameRowCells(cached.row, row)))
                cached.row = row;
              else uncached.push({ index, row });
            }
            if (uncached.length > 0) {
              const fontSize = Number.parseFloat(style.fontSize) || 12;
              const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.333;
              const result = measureRowsFullHeight(
                probe,
                uncached,
                columns,
                sizes,
                fontSize,
                lineHeight,
                MAX_SYNC_SCAN_CHARS,
              );
              remaining = result.remaining;
              for (const [index, entry] of result.measured) cache.set(index, entry);
              if (cache.size > MAX_CACHED_ROW_HEIGHTS) {
                const keep = new Set(mounted);
                for (const index of cache.keys()) {
                  if (cache.size <= MAX_CACHED_ROW_HEIGHTS) break;
                  if (!keep.has(index)) cache.delete(index);
                }
              }
            }
            next = mounted.flatMap((index) => {
              const height = cache.get(index)?.height;
              return height !== undefined && height > BASE_ROW_HEIGHT ? [{ index, height }] : [];
            });
          }
          if (!sameRowHeights(next, heights)) {
            heights = next;
            Queue.offerUnsafe(queue, { _tag: "rowHeights", heights });
          }
          return remaining;
        };

        const draw = () => {
          frame = 0;
          if (meta === null) return;
          const columns = meta.columns;
          const width = node.clientWidth;
          const rowHeader = rowHeaderWidth(meta.count);
          // The gutter widens as indexing counts more rows, which leaves the columns less room.
          if (rowAt(0) !== undefined && measuredFor !== width - rowHeader) {
            measuredFor = width - rowHeader;
            const next = measure(columns, width, rowHeader);
            if (!sameNumbers(next, sizes)) {
              sizes = next;
              Queue.offerUnsafe(queue, { _tag: "sized", sizes });
            }
          }
          const visible = visibleColumns(sizes, columns, node.scrollLeft, width, rowHeader);
          if (visible.first !== shownColumns.first || visible.end !== shownColumns.end) {
            shownColumns = visible;
            Queue.offerUnsafe(queue, { _tag: "scrolledColumns", ...visible });
          }
          const at = geometry(node, part("header"), meta);
          request(0);
          for (let index = at.first + 1; index <= at.end; index += PREVIEW_PAGE_ROWS)
            request(Math.floor(index / PREVIEW_PAGE_ROWS));
          request(Math.floor(at.end / PREVIEW_PAGE_ROWS));
          if (shown.first !== at.first || shown.end !== at.end || shown.stamp !== stamp) {
            shown = { first: at.first, end: at.end, stamp };
            Queue.offerUnsafe(queue, {
              _tag: "rows",
              header: rowAt(0) ?? null,
              start: at.first + 1,
              rows: Array.from(
                { length: at.end - at.first },
                (_, offset) => rowAt(at.first + 1 + offset) ?? [],
              ),
            });
          }
          const remaining = measureRowHeights(at.first + 1, at.end, columns);
          place();
          if (remaining) schedule();
        };
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(draw);
        };

        const copy = wholeFileCopy(node, worker, args.text, (notice) =>
          Queue.offerUnsafe(queue, notice),
        );
        // apps/web VirtualTablePreview: selected cells copy as rows and columns.
        const copyCells = (event: ClipboardEvent) => {
          if (event.defaultPrevented || !event.clipboardData || meta === null) return;
          const selection = node.ownerDocument.getSelection();
          if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
          const cells = selectedTableCells(node, selection.getRangeAt(0), {
            columns: meta.columns,
            header: rowAt(0),
            rowAt,
          });
          if (cells === undefined) return;
          event.preventDefault();
          event.clipboardData.setData("text/plain", toTsv(cells));
        };
        node.addEventListener("copy", copyCells);
        worker.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
          const result = event.data;
          copy.received(result);
          if (result.type === "meta") {
            const { type: _type, ...next } = result;
            meta = next;
            Queue.offerUnsafe(queue, { _tag: "meta", meta: next });
            stamp += 1;
            schedule();
          } else if (result.type === "page") {
            pending.delete(result.index);
            pages.delete(result.index);
            pages.set(result.index, result.rows);
            if (pages.size > MAX_CACHED_PAGES) {
              const evicted = [...pages.keys()].find((key) => key !== 0);
              if (evicted !== undefined) pages.delete(evicted);
            }
            if (result.index === 0) measuredFor = -1;
            stamp += 1;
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
        // Rows the view redraws, or gives a new min-height, are placed before the frame paints.
        // The mount's own writes (spacer height, layer top) are skipped.
        const redrawn = new MutationObserver((records) => {
          const spacer = part("spacer");
          const layer = part("layer");
          if (
            records.some(
              (record) =>
                record.type === "childList" ||
                (record.target !== spacer && record.target !== layer),
            )
          )
            place();
        });
        redrawn.observe(node, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["style"],
        });
        node.addEventListener("scroll", schedule, { passive: true });
        const resize = new ResizeObserver(schedule);
        resize.observe(node);
        worker.postMessage(
          {
            type: "open",
            ...(args.text === null ? { src: args.url } : { text: args.text }),
            sizeBytes: args.sizeBytes,
            allowLargeFile: args.allowLargeFile,
            delimiter: args.delimiter,
          },
          [],
        );

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (frame !== 0) cancelAnimationFrame(frame);
            copy.close();
            node.removeEventListener("copy", copyCells);
            redrawn.disconnect();
            probe.remove();
            resize.disconnect();
            node.removeEventListener("scroll", schedule);
            worker.terminate();
          }),
        );
        return yield* Effect.never;
      }),
    ),
);

const DelimitedTablePreviewMessage = UiSchema.TaggedEnum({
  ReceivedMeta: { meta: TextMeta },
  FailedViewer: { failure: PreviewFailure },
  SizedColumns: { sizes: Schema.Array(Schema.Number) },
  ScrolledColumns: { first: Schema.Number, end: Schema.Number },
  MeasuredRowHeights: { heights: Schema.Array(RowHeight) },
  ShowedRows: {
    header: Schema.NullOr(Schema.Array(Schema.String)),
    start: Schema.Number,
    rows: Schema.Array(Schema.Array(Schema.String)),
  },
  PressedRetry: {},
  PressedLoadAnyway: {},
  NoticedCopy: { notice: CopyNotice },
});

const toMessage = (event: TableEvent) => {
  switch (event._tag) {
    case "copyBusy":
    case "copyStaged":
    case "copyFailed":
      return DelimitedTablePreviewMessage.NoticedCopy({ notice: event });
    case "meta":
      return DelimitedTablePreviewMessage.ReceivedMeta({ meta: event.meta });
    case "failed":
      return DelimitedTablePreviewMessage.FailedViewer({ failure: event.failure });
    case "sized":
      return DelimitedTablePreviewMessage.SizedColumns({ sizes: event.sizes });
    case "rowHeights":
      return DelimitedTablePreviewMessage.MeasuredRowHeights({ heights: event.heights });
    case "scrolledColumns":
      return DelimitedTablePreviewMessage.ScrolledColumns({ first: event.first, end: event.end });
    case "rows":
      return DelimitedTablePreviewMessage.ShowedRows({
        header: event.header,
        start: event.start,
        rows: event.rows,
      });
  }
};

const ROW_HEADER_CLASS =
  "sticky left-0 z-1 shrink-0 border-r border-border bg-background px-2 py-1.5 text-right font-normal text-muted-foreground tabular-nums select-none";
const CELL_CLASS =
  "shrink-0 border-r border-border/40 px-3 py-1.5 whitespace-pre-wrap break-words tabular-nums";

export const DelimitedTablePreview = Html.component({
  name: "DelimitedTablePreview",
  props: Schema.Struct({
    name: Schema.String,
    /** The file's download URL, read by the worker unless `text` holds the whole table. */
    url: Schema.String,
    text: Schema.NullOr(Schema.String),
    sizeBytes: Schema.Number,
    delimiter: Schema.Literals([",", "\t"]),
    /** The app and environment share a machine: no download limit, as apps/web's isLocalFile. */
    isLocalFile: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    meta: Schema.NullOr(TextMeta),
    error: Schema.NullOr(PreviewFailure),
    attempt: Schema.Number,
    /** Load anyway was pressed for a table past the viewer's download limit. */
    loadAnyway: Schema.Boolean,
    header: Schema.NullOr(Schema.Array(Schema.String)),
    start: Schema.Number,
    rows: Schema.Array(Schema.Array(Schema.String)),
    sizes: Schema.Array(Schema.Number),
    columnStart: Schema.Number,
    columnEnd: Schema.Number,
    /** Rows a cell out of view makes taller than one step (apps/web's full-row heights). */
    rowHeights: Schema.Array(RowHeight),
  }),
  message: DelimitedTablePreviewMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({
    meta: null,
    error: null,
    attempt: 0,
    loadAnyway: false,
    header: null,
    start: 1,
    rows: [],
    sizes: [],
    columnStart: 0,
    columnEnd: INITIAL_COLUMNS,
    rowHeights: [],
  }),
  update: {
    ReceivedMeta: ($, { meta }) => $.evolve({ meta }),
    FailedViewer: ($, { failure }) => $.evolve({ error: failure }),
    SizedColumns: ($, { sizes }) => $.evolve({ sizes }),
    ScrolledColumns: ($, { first, end }) => $.evolve({ columnStart: first, columnEnd: end }),
    MeasuredRowHeights: ($, { heights }) => $.evolve({ rowHeights: heights }),
    NoticedCopy: ($, { notice }) =>
      $.send(Toast.Owner, copyNoticeToast(messagesFor($.reads.i18n.locale), notice)),
    ShowedRows: ($, { header, start, rows }) => $.evolve({ header, start, rows }),
    PressedRetry: ($) =>
      $.evolve({
        error: null,
        meta: null,
        header: null,
        rows: [],
        attempt: (value) => value + 1,
      }),
    PressedLoadAnyway: ($) =>
      $.evolve({
        error: null,
        meta: null,
        header: null,
        rows: [],
        attempt: (value) => value + 1,
        loadAnyway: true,
      }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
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
                  onPress: DelimitedTablePreviewMessage.PressedLoadAnyway(),
                  sizeBytes: model.error.sizeBytes,
                  src: props.url,
                },
          )
        : SurfaceFailure(
            h,
            m,
            failureText(m, model.error),
            DelimitedTablePreviewMessage.PressedRetry(),
          );
    }
    const meta = model.meta;
    const columns = meta?.columns ?? 0;
    const sizeOf = (column: number) => model.sizes[column] ?? 128;
    const rowHeader = rowHeaderWidth(meta?.count ?? 0);
    const ready = meta !== null && (meta.count === 0 || model.header !== null);
    const columnStart = Math.min(model.columnStart, columns);
    const columnIndexes = Array.from(
      { length: Math.max(0, Math.min(columns, model.columnEnd) - columnStart) },
      (_, offset) => columnStart + offset,
    );
    let before = 0;
    for (let column = 0; column < columnStart; column += 1) before += sizeOf(column);
    let after = 0;
    for (let column = columnStart + columnIndexes.length; column < columns; column += 1)
      after += sizeOf(column);
    // Stand-ins for the columns out of view keep the row its full width.
    const gap = (key: string, width: number) =>
      width > 0
        ? h.div
            .key(key)
            .class("shrink-0")
            .style({ width: `${width}px` })
        : null;
    // Keyed: the header appears once data is ready, and an unkeyed one would take over the
    // spacer's element along with the height the mount wrote on it.
    const header = h.div
      .key("header")
      .attr("data-table-header", "")
      .attr("role", "row")
      .class(
        "sticky top-0 z-10 flex min-h-[29px] w-max min-w-full border-b border-border bg-muted/60 font-medium backdrop-blur",
      )
      .children(
        h.div
          .class("sticky left-0 z-10 shrink-0 border-r border-border bg-background")
          .style({ width: `${rowHeader}px` }),
        gap("before", before),
        columnIndexes.map((column) => {
          const label = model.header?.[column] ?? columnLabel(column);
          return h.div
            .key(`h${column}`)
            .attr("role", "columnheader")
            .attr("aria-colindex", String(column + 1))
            .attr("title", label)
            .class(
              "shrink-0 overflow-hidden border-r border-border/40 px-3 py-1.5 text-ellipsis whitespace-pre",
            )
            .style({ width: `${sizeOf(column)}px` })
            .children(label);
        }),
        gap("after", after),
      );
    const minHeights = new Map(model.rowHeights.map(({ index, height }) => [index, height]));
    const rows = model.rows.map((cells, offset) => {
      const index = model.start + offset;
      const minHeight = minHeights.get(index);
      return h.div
        .key(`r${index}`)
        .attr("role", "row")
        .attr("style", minHeight === undefined ? undefined : `min-height:${minHeight}px`)
        .attr("aria-rowindex", String(index + 1))
        .attr("data-preview-row", String(index))
        .class(
          `flex min-h-[29px] border-b border-border/60 ${(index - 1) % 2 ? "bg-muted/30" : ""}`,
        )
        .children(
          h.div
            .attr("role", "rowheader")
            .class(ROW_HEADER_CLASS)
            .style({ width: `${rowHeader}px` })
            .children(h.span.class("sticky top-0 block").children(String(index))),
          gap("before", before),
          columnIndexes.map((column) =>
            h.div
              .key(`c${column}`)
              .attr("role", "cell")
              .attr("aria-colindex", String(column + 1))
              .class(CELL_CLASS)
              .style({ width: `${sizeOf(column)}px` })
              .children(cells[column] ?? ""),
          ),
          gap("after", after),
        );
    });
    return h.div.class("relative flex min-h-0 flex-1 flex-col").children(
      h.div
        .attr("role", "status")
        .class(
          "flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums",
        )
        .children(meta === null ? "" : metaText(m, meta, true)),
      meta?.columnsTruncated === true
        ? SurfaceNotice(
            h,
            m(msg("Showing the first 1,024 columns. Source and Save retain every column.")),
          )
        : null,
      h.div.class("relative flex min-h-0 flex-1 flex-col").children(
        h.div
          .key(`table:${props.url}:${model.attempt}`)
          .attr("role", "table")
          .attr("aria-label", props.name)
          .attr("aria-rowcount", meta === null ? undefined : String(meta.count))
          .attr("aria-colcount", meta === null ? undefined : String(columns))
          .attr("tabindex", "0")
          .attr("aria-keyshortcuts", "Space Shift+Space")
          .class("min-h-0 flex-1 overflow-auto bg-background text-xs outline-none contain-strict")
          .onMount(
            MountDelimitedTable({
              url: props.url,
              text: props.text,
              sizeBytes: props.sizeBytes,
              delimiter: props.delimiter,
              allowLargeFile,
            }).pipe(Mount.map(toMessage)),
          )
          .children(
            ready && meta.count > 0 ? header : null,
            h.div
              .key("spacer")
              .attr("data-table-spacer", "")
              .class("relative min-w-full")
              .children(
                h.div
                  .attr("data-table-layer", "")
                  .attr("role", "rowgroup")
                  .class("absolute left-0 w-max min-w-full")
                  .children(ready ? rows : []),
              ),
          ),
        !ready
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
