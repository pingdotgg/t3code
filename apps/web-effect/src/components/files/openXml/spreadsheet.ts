import {
  cellAtPoint,
  extendTo,
  parseHyperlinkLocation,
  rangeRect,
  safeExternalHyperlink,
  selectionKeyReducer,
  type CellAddr,
  type CellRange,
  type GridMeta,
  type HyperlinkRegion,
  type Selection,
} from "@betteroffice/xlsx/headless";
import { resolveEventKeys, type ShortcutEventLike } from "@t3tools/shared/keybindings";
import { parseUrl } from "@t3tools/shared/url";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import { writeClipboardText } from "../../../lib/clipboardText.ts";
import type { Renderer, RendererCallbacks } from "./pages.ts";
import {
  contains,
  copyRange,
  coverMerges,
  extendSelection,
  LAST_CELL,
  selectCell,
  selectedRange,
  settleMerges,
  sheetSelectionKey,
  skipHidden,
  type Span,
} from "./sheetSelection.ts";
import {
  createWorkerClient,
  isEngineError,
  type Method,
  type WorkerClient,
} from "./workerClient.ts";
import { isPressMove } from "../../../lib/pressPointer.ts";

// apps/web's Spreadsheet: its workbook worker paints the visible cells; this window scrolls,
// selects, copies, follows links, resizes tracks, draws the headers and switches sheets.

export type WorkbookView = {
  readonly digitWidth: number;
  readonly themeFonts: { readonly major: string; readonly minor: string };
};

type SheetInfo = {
  readonly sheetNames: ReadonlyArray<string>;
  readonly activeSheet: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly frozenRows: number;
  readonly frozenCols: number;
  readonly initialScrollX: number;
  readonly initialScrollY: number;
};

export type SheetLayout = {
  readonly info: SheetInfo;
  readonly used: CellRange | undefined;
  readonly merges: ReadonlyArray<CellRange>;
  readonly hyperlinks: ReadonlyArray<HyperlinkRegion>;
  readonly hidden: { readonly rows: ReadonlyArray<Span>; readonly columns: ReadonlyArray<Span> };
  readonly chartWidth: number;
  readonly chartHeight: number;
};

type SheetTab = { readonly index: number; readonly name: string };

type Viewport = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type FrameRequest = Viewport & {
  readonly sheet: number;
  readonly ratio: number;
  readonly offset: { readonly x: number; readonly y: number };
  readonly wider: Viewport | undefined;
};

type Frame = {
  readonly bitmap: ImageBitmap;
  readonly viewport: Viewport;
  readonly grid: GridMeta | undefined;
  readonly hyperlinks: ReadonlyArray<HyperlinkRegion>;
  readonly frozen: { readonly width: number; readonly height: number };
  readonly end: { readonly x: number; readonly y: number } | undefined;
};

type Point = { readonly x: number; readonly y: number };

type SheetMethods = {
  readonly open: Method<
    { readonly bytes: ArrayBuffer; readonly view: WorkbookView },
    { readonly tabs: ReadonlyArray<SheetTab>; readonly layout: SheetLayout } | undefined
  >;
  readonly show: Method<{ readonly sheet: number }, SheetLayout>;
  readonly resize: Method<
    {
      readonly sheet: number;
      readonly axis: "row" | "column";
      readonly index: number;
      readonly delta: number;
    },
    Pick<SheetLayout, "info" | "chartWidth" | "chartHeight">
  >;
  readonly frame: Method<FrameRequest, Frame | undefined>;
  readonly position: Method<
    { readonly sheet: number; readonly cell: CellAddr },
    { readonly start: Point; readonly next: Point } | undefined
  >;
  readonly cells: Method<
    { readonly sheet: number; readonly range: CellRange },
    ReadonlyArray<ReadonlyArray<string>>
  >;
  readonly copy: Method<{ readonly sheet: number; readonly range: CellRange }, string | undefined>;
};

type Engine = WorkerClient<SheetMethods>;

type Painted = { readonly request: FrameRequest; readonly frame: Frame };

/** Excel's light headers and green selection, on the sheet's white paper in every theme. */
const COLOURS = {
  header: "#f5f5f5",
  label: "#5c5c5c",
  line: "#d4d4d4",
  edge: "#bdbdbd",
  corner: "#c8c8c8",
  selectedHeader: "#d3ecdd",
  selectedLabel: "#185c37",
  accent: "#217346",
  selection: "rgba(33, 115, 70, 0.12)",
};
const HEADERS = { width: 44, height: 20 };

const columnName = (index: number): string =>
  (index < 26 ? "" : columnName(Math.floor(index / 26) - 1)) +
  String.fromCharCode(65 + (index % 26));

const trackIndex = (start: number, indices: ReadonlyArray<number> | undefined, position: number) =>
  indices?.[position] ?? start + position;

/** apps/web's `externalUrl`: only links the host may open outside the app. */
const EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const externalUrl = (href: string) => {
  const url = parseUrl(href);
  return url && EXTERNAL_SCHEMES.has(url.protocol) ? url.href : undefined;
};

const cachedViewport = (frame: Viewport, viewport: Viewport) => ({
  x: Math.max(frame.x, Math.min(viewport.x, frame.x + Math.max(0, frame.width - viewport.width))),
  y: Math.max(frame.y, Math.min(viewport.y, frame.y + Math.max(0, frame.height - viewport.height))),
});

const bufferedViewport = (viewport: Viewport): Viewport => {
  const marginX = Math.min(128, viewport.width / 4);
  const marginY = Math.min(256, viewport.height / 3);
  const x = Math.max(0, viewport.x - marginX);
  const y = Math.max(0, viewport.y - marginY);
  return {
    x,
    y,
    width: viewport.width + viewport.x - x + marginX,
    height: viewport.height + viewport.y - y + marginY,
  };
};

const covers = (frame: Viewport, current: Viewport) =>
  frame.x <= current.x &&
  frame.y <= current.y &&
  frame.x + frame.width >= current.x + current.width &&
  frame.y + frame.height >= current.y + current.height;

/** apps/web's `paintCells`: the frozen panes stay put, the cells past them follow the scroll. */
function paintCells(
  context: CanvasRenderingContext2D,
  painted: Painted,
  input: Viewport & { readonly ratio: number },
) {
  const { request, frame } = painted;
  const panes = frame.frozen;
  const ratio = input.ratio;
  const scale = ratio / request.ratio;
  const origin = { x: HEADERS.width * ratio, y: HEADERS.height * ratio };
  const columns = [
    { start: 0, end: Math.min(panes.width, input.width), shift: 0 },
    { start: panes.width, end: input.width, shift: frame.viewport.x - input.x },
  ];
  const rows = [
    { start: 0, end: Math.min(panes.height, input.height), shift: 0 },
    { start: panes.height, end: input.height, shift: frame.viewport.y - input.y },
  ];
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, context.canvas.width, context.canvas.height);
  for (const row of rows) {
    for (const column of columns) {
      if (row.end <= row.start || column.end <= column.start) continue;
      const left = Math.round(
        origin.x + Math.max(column.start, column.start + column.shift) * ratio,
      );
      const top = Math.round(origin.y + Math.max(row.start, row.start + row.shift) * ratio);
      const right = Math.round(origin.x + column.end * ratio);
      const bottom = Math.round(origin.y + row.end * ratio);
      if (left >= right || top >= bottom) continue;
      context.save();
      context.beginPath();
      context.rect(left, top, right - left, bottom - top);
      context.clip();
      context.drawImage(
        frame.bitmap,
        Math.round(origin.x + column.shift * ratio - request.offset.x * scale),
        Math.round(origin.y + row.shift * ratio - request.offset.y * scale),
        frame.bitmap.width * scale,
        frame.bitmap.height * scale,
      );
      context.restore();
    }
  }
  context.restore();
}

/** apps/web's `shiftGrid`: a frame's tracks moved as `paintCells` moved its cells. */
function shiftGrid(
  grid: GridMeta,
  frozen: { readonly rows: number; readonly cols: number },
  panes: { readonly width: number; readonly height: number },
  shift: { readonly x: number; readonly y: number },
): GridMeta {
  if (shift.x === 0 && shift.y === 0) return grid;
  const axis = (
    offsets: ReadonlyArray<number>,
    start: number,
    indices: ReadonlyArray<number> | undefined,
    count: number,
    edge: number,
    by: number,
  ) => {
    const fixed =
      count === 0
        ? -1
        : offsets.findIndex((_, position) => trackIndex(start, indices, position) >= count);
    return offsets.map((offset, position) => {
      if (fixed === -1 && count > 0) return offset;
      if (position <= fixed) return offset;
      return count === 0 ? offset + by : Math.max(edge, offset + by);
    });
  };
  return {
    ...grid,
    colOffsets: axis(
      grid.colOffsets,
      grid.startCol,
      grid.colIndices,
      frozen.cols,
      panes.width,
      shift.x,
    ),
    rowOffsets: axis(
      grid.rowOffsets,
      grid.startRow,
      grid.rowIndices,
      frozen.rows,
      panes.height,
      shift.y,
    ),
  };
}

/** The drawing calls the header and selection painters make, so a test can record them. */
export type SheetPainter = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "restore"
  | "setTransform"
  | "beginPath"
  | "closePath"
  | "rect"
  | "clip"
  | "fill"
  | "fillRect"
  | "fillText"
  | "strokeRect"
  | "moveTo"
  | "lineTo"
  | "stroke"
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "font"
  | "textAlign"
  | "textBaseline"
> & { readonly measureText: (text: string) => { readonly width: number } };

const line = (
  context: SheetPainter,
  colour: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
) => {
  context.strokeStyle = colour;
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(x1, y1);
  context.lineTo(x2, y2);
  context.stroke();
};

/** apps/web's `paintHeaders`: column letters and row numbers, the selected ones tinted. */
export function paintHeaders(
  context: SheetPainter,
  grid: GridMeta,
  input: {
    readonly ratio: number;
    readonly width: number;
    readonly height: number;
    readonly selected: CellRange;
  },
) {
  const selected = input.selected;
  context.save();
  context.setTransform(input.ratio, 0, 0, input.ratio, 0, 0);
  context.fillStyle = COLOURS.header;
  context.fillRect(0, 0, input.width, HEADERS.height);
  context.fillRect(0, 0, HEADERS.width, input.height);
  context.font = "11px ui-sans-serif, system-ui, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  const header = (
    x: number,
    y: number,
    width: number,
    height: number,
    label: string,
    active: boolean,
    clip: Viewport,
  ) => {
    if (width <= 0 || height <= 0) return;
    const columns = y === 0;
    context.save();
    context.beginPath();
    context.rect(clip.x, clip.y, clip.width, clip.height);
    context.clip();
    if (active) {
      context.fillStyle = COLOURS.selectedHeader;
      context.fillRect(x, y, width, height);
      context.fillStyle = COLOURS.accent;
      context.fillRect(
        columns ? x : x + width - 2,
        columns ? y + height - 2 : y,
        columns ? width : 2,
        columns ? 2 : height,
      );
    }
    if (columns ? context.measureText(label).width + 2 <= width : height >= 9) {
      context.fillStyle = active ? COLOURS.selectedLabel : COLOURS.label;
      context.fillText(label, x + width / 2, y + height / 2 + 0.5);
    }
    const endX = columns ? x + width : x;
    const endY = columns ? y : y + height;
    line(
      context,
      COLOURS.line,
      endX,
      endY,
      columns ? endX : endX + width,
      columns ? endY + height : endY,
    );
    context.restore();
  };
  grid.colOffsets.slice(0, -1).forEach((offset, position) => {
    const index = trackIndex(grid.startCol, grid.colIndices, position);
    header(
      HEADERS.width + offset,
      0,
      (grid.colOffsets[position + 1] ?? offset) - offset,
      HEADERS.height,
      columnName(index),
      index >= selected.left && index <= selected.right,
      { x: HEADERS.width, y: 0, width: input.width - HEADERS.width, height: HEADERS.height },
    );
  });
  grid.rowOffsets.slice(0, -1).forEach((offset, position) => {
    const index = trackIndex(grid.startRow, grid.rowIndices, position);
    header(
      0,
      HEADERS.height + offset,
      HEADERS.width,
      (grid.rowOffsets[position + 1] ?? offset) - offset,
      String(index + 1),
      index >= selected.top && index <= selected.bottom,
      { x: 0, y: HEADERS.height, width: HEADERS.width, height: input.height - HEADERS.height },
    );
  });
  line(context, COLOURS.edge, 0, HEADERS.height, input.width, HEADERS.height);
  line(context, COLOURS.edge, HEADERS.width, 0, HEADERS.width, input.height);
  // Excel's select-all corner: a small triangle pointing at the cells.
  context.fillStyle = COLOURS.corner;
  context.beginPath();
  context.moveTo(HEADERS.width - 4, HEADERS.height - 12);
  context.lineTo(HEADERS.width - 4, HEADERS.height - 4);
  context.lineTo(HEADERS.width - 12, HEADERS.height - 4);
  context.closePath();
  context.fill();
  context.restore();
}

/** apps/web's `paintSelection`: the selected range outlined and tinted, its active cell clear. */
export function paintSelection(
  context: SheetPainter,
  grid: GridMeta,
  input: {
    readonly ratio: number;
    readonly width: number;
    readonly height: number;
    readonly range: CellRange;
    readonly active: CellRange;
  },
) {
  const range = rangeRect(grid, input.range);
  if (!range || range.w <= 0 || range.h <= 0) return;
  const active = rangeRect(grid, input.active);
  context.save();
  context.setTransform(
    input.ratio,
    0,
    0,
    input.ratio,
    HEADERS.width * input.ratio,
    HEADERS.height * input.ratio,
  );
  context.beginPath();
  context.rect(0, 0, input.width, input.height);
  context.clip();
  const sameRect =
    active !== null &&
    range.x === active.x &&
    range.y === active.y &&
    range.w === active.w &&
    range.h === active.h;
  if (!sameRect) {
    context.beginPath();
    context.rect(range.x, range.y, range.w, range.h);
    if (active) context.rect(active.x, active.y, active.w, active.h);
    context.fillStyle = COLOURS.selection;
    context.fill("evenodd");
  }
  context.strokeStyle = COLOURS.accent;
  context.lineWidth = 2;
  context.strokeRect(range.x, range.y, range.w, range.h);
  context.restore();
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
};

type Resizing = {
  readonly axis: "row" | "column";
  readonly pointerId: number;
  readonly pointerType: string;
  readonly index: number;
  readonly start: number;
  readonly edge: number;
  delta: number;
};

/** One sheet's scrolling grid; returns its cleanup. */
function mountGrid(
  parent: HTMLElement,
  engine: Engine,
  layout: SheetLayout,
  options: {
    readonly m: M;
    readonly setNotice: (text: string) => void;
    readonly initialCell: CellAddr | undefined;
    readonly initialSelection: Selection | undefined;
    /** A link followed from the keyboard keeps focus on the grid it opens. */
    readonly initialFocus: boolean;
    readonly navigate: (sheet: string, cell: CellAddr) => void;
  },
) {
  const { m, setNotice, initialCell, initialSelection } = options;
  const controller = new AbortController();
  let info = layout.info;
  let chartWidth = layout.chartWidth;
  let chartHeight = layout.chartHeight;
  const sheet = info.activeSheet;
  const sheetName = info.sheetNames[sheet] ?? "";
  const frozen = { rows: info.frozenRows, cols: info.frozenCols };
  // The sheet is white in every theme, so its scrollbars keep the light theme's thumb.
  const root = make(
    "div",
    "relative min-h-0 min-w-0 flex-1 select-none overflow-auto bg-white scheme-light outline-none [--app-scrollbar-thumb-hover:rgb(191_191_191)] [--app-scrollbar-thumb:rgb(217_217_217)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
  );
  root.dir = "ltr";
  root.tabIndex = 0;
  root.setAttribute("aria-keyshortcuts", "Space Shift+Space");
  root.setAttribute("role", "grid");
  root.setAttribute("aria-label", sheetName);
  root.setAttribute("aria-readonly", "true");
  root.setAttribute("aria-multiselectable", "true");
  root.setAttribute("aria-rowcount", String(LAST_CELL.row + 1));
  root.setAttribute("aria-colcount", String(LAST_CELL.col + 1));
  const space = make("div", "pointer-events-none absolute left-0 top-0");
  space.setAttribute("aria-hidden", "true");
  const sticky = make("div", "sticky left-0 top-0 h-0 w-0");
  sticky.setAttribute("aria-hidden", "true");
  const canvas = make("canvas", "absolute left-0 top-0 block");
  // Touch on the headers resizes tracks rather than scrolling the sheet.
  const columnBand = make("div", "absolute left-11 top-0 h-5 touch-none");
  const rowBand = make("div", "absolute left-0 top-5 w-11 touch-none");
  sticky.append(canvas, columnBand, rowBand);
  // The cells around the active one, for screen readers; the canvas shows them to everyone else.
  const reader = make("div", "sr-only");
  root.append(space, sticky, reader);
  parent.append(root);
  const context = canvas.getContext("2d");

  const at = (cell: CellAddr) => selectCell(cell, layout.merges, layout.hidden);
  let selection = initialCell ? at(initialCell) : (initialSelection ?? at({ row: 0, col: 0 }));
  let painted: Painted | undefined;
  let grid: GridMeta | undefined;
  let drawn = { x: 0, y: 0 };
  let end: { readonly x: number; readonly y: number } | undefined;
  let left = info.initialScrollX;
  let top = info.initialScrollY;
  let reachX = 0;
  let reachY = 0;
  let raf = 0;
  let requested = "";
  let sent = 0;
  let received = 0;
  let drag = false;
  let header: "row" | "column" | "all" | undefined;
  let pressed: CellAddr | undefined;
  let resizing: Resizing | undefined;
  let resizingPending = false;
  let readController: AbortController | undefined;
  let revealController: AbortController | undefined;

  const range = () => selectedRange(selection, layout.merges);

  const resizeArea = () => {
    const width = Math.min(
      (end?.x ?? Infinity) + (painted?.frame.frozen.width ?? 0),
      Math.max(info.contentWidth, chartWidth, reachX, left + root.clientWidth) + root.clientWidth,
    );
    const height = Math.min(
      (end?.y ?? Infinity) + (painted?.frame.frozen.height ?? 0),
      Math.max(info.contentHeight, chartHeight, reachY, top + root.clientHeight) +
        root.clientHeight,
    );
    space.style.width = `${HEADERS.width + width}px`;
    space.style.height = `${HEADERS.height + height}px`;
  };

  const schedule = () => {
    if (raf || controller.signal.aborted) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      paint();
    });
  };

  const paint = () => {
    if (!context) return;
    // A thread pop-out's own screen, which may not be the main window's.
    const ratio = (root.ownerDocument.defaultView ?? window).devicePixelRatio || 1;
    const width = root.clientWidth;
    const height = root.clientHeight;
    const size = { width: width - HEADERS.width, height: height - HEADERS.height };
    if (size.width <= 0 || size.height <= 0) return;
    columnBand.style.width = `${size.width}px`;
    rowBand.style.height = `${size.height}px`;
    left = root.scrollLeft;
    top = root.scrollTop;
    resizeArea();
    const viewport = { x: left, y: top, ...size };
    drawn = painted ? cachedViewport(painted.frame.viewport, viewport) : viewport;
    const input: FrameRequest = {
      sheet,
      ...viewport,
      ratio,
      offset: { x: 0, y: 0 },
      wider: bufferedViewport(viewport),
    };
    const key = JSON.stringify(input);
    const needsFrame =
      !painted ||
      requested === "" ||
      drawn.x !== left ||
      drawn.y !== top ||
      painted.request.width !== size.width ||
      painted.request.height !== size.height ||
      painted.request.ratio !== ratio;
    if (needsFrame && key !== requested) {
      requested = key;
      sent += 1;
      const order = sent;
      void engine
        .call("frame", input, { key: "frame", signal: controller.signal })
        .then((reply) => {
          if (order < received || controller.signal.aborted) {
            reply?.bitmap.close();
            return;
          }
          received = order;
          if (!reply) {
            if (requested === key) requested = "";
            setNotice(m(msg("These cells could not be drawn. Try scrolling to another area.")));
            return;
          }
          const current = {
            x: root.scrollLeft,
            y: root.scrollTop,
            width: root.clientWidth - HEADERS.width,
            height: root.clientHeight - HEADERS.height,
          };
          if (
            painted &&
            covers(painted.frame.viewport, current) &&
            !covers(reply.viewport, current)
          ) {
            reply.bitmap.close();
            if (requested === key) requested = JSON.stringify(painted.request);
            return;
          }
          setNotice("");
          painted?.frame.bitmap.close();
          painted = { request: input, frame: reply };
          end = reply.end;
          schedule();
        })
        .catch((cause: unknown) => {
          const superseded = isEngineError(cause) && cause.superseded;
          if (!superseded && !controller.signal.aborted) {
            if (requested === key) requested = "";
            setNotice(m(msg("These cells could not be drawn.")));
          }
        });
    }
    if (
      canvas.width !== Math.round(width * ratio) ||
      canvas.height !== Math.round(height * ratio)
    ) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    if (!painted) {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
    paintCells(context, painted, { ratio, ...drawn, ...size });
    grid =
      painted.frame.grid &&
      shiftGrid(painted.frame.grid, frozen, painted.frame.frozen, {
        x: painted.frame.viewport.x - drawn.x,
        y: painted.frame.viewport.y - drawn.y,
      });
    if (!grid) return;
    const anchor = selection.anchor;
    const selected = range();
    paintSelection(context, grid, {
      ratio,
      ...size,
      range: selected,
      active: coverMerges(
        { top: anchor.row, left: anchor.col, bottom: anchor.row, right: anchor.col },
        layout.merges,
      ),
    });
    paintHeaders(context, grid, { ratio, width, height, selected });
    if (resizing) {
      const edge = resizing.edge + resizing.delta;
      context.save();
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.strokeStyle = COLOURS.accent;
      context.lineWidth = 1;
      context.setLineDash([4, 3]);
      context.beginPath();
      if (resizing.axis === "column") {
        context.moveTo(edge + HEADERS.width, 0);
        context.lineTo(edge + HEADERS.width, height);
      } else {
        context.moveTo(0, edge + HEADERS.height);
        context.lineTo(width, edge + HEADERS.height);
      }
      context.stroke();
      context.restore();
    }
  };

  const showReader = (first: CellAddr, rows: ReadonlyArray<ReadonlyArray<string>>) =>
    reader.replaceChildren(
      ...rows.map((cells, r) => {
        const row = make("div");
        row.setAttribute("role", "row");
        row.setAttribute("aria-rowindex", String(first.row + r + 1));
        row.append(
          ...cells.map((text, c) => {
            const cell = make("span");
            const col = first.col + c;
            cell.id = `office-cell-${first.row + r}-${col}`;
            cell.setAttribute("role", "gridcell");
            cell.setAttribute("aria-colindex", String(col + 1));
            cell.setAttribute("aria-label", `${columnName(col)}${first.row + r + 1}`);
            cell.textContent = text;
            return cell;
          }),
        );
        return row;
      }),
    );

  const read = () => {
    const focus = selection.focus;
    root.setAttribute("aria-activedescendant", `office-cell-${focus.row}-${focus.col}`);
    readController?.abort();
    const request = new AbortController();
    readController = request;
    const first = { row: Math.max(0, focus.row - 5), col: Math.max(0, focus.col - 3) };
    const cells = {
      top: first.row,
      left: first.col,
      bottom: Math.min(LAST_CELL.row, first.row + 10),
      right: Math.min(LAST_CELL.col, first.col + 6),
    };
    void engine
      .call("cells", { sheet, range: cells }, { key: "reader", signal: request.signal })
      .then((rows) => {
        if (!controller.signal.aborted && !request.signal.aborted) showReader(first, rows);
      })
      .catch(() => undefined);
  };

  const select = (next: Selection) => {
    // A newer selection replaces any jump still waiting for its cell position.
    revealController?.abort();
    selection = next;
    read();
    schedule();
  };

  const reveal = () => {
    const cell = selection.focus;
    const revealing = new AbortController();
    revealController = revealing;
    void engine
      .call("position", { sheet, cell }, { key: "position", signal: revealing.signal })
      .then((position) => {
        if (!position || revealing.signal.aborted) return;
        const panes = painted?.frame.frozen ?? { width: 0, height: 0 };
        const place = (start: number, next: number, current: number, visible: number) =>
          start < current ? start : next > current + visible ? next - visible : current;
        const x =
          cell.col < info.frozenCols
            ? left
            : place(
                position.start.x,
                position.next.x,
                left,
                root.clientWidth - HEADERS.width - panes.width,
              );
        const y =
          cell.row < info.frozenRows
            ? top
            : place(
                position.start.y,
                position.next.y,
                top,
                root.clientHeight - HEADERS.height - panes.height,
              );
        reachX = Math.max(reachX, x + root.clientWidth);
        reachY = Math.max(reachY, y + root.clientHeight);
        resizeArea();
        root.scrollTo({ left: Math.max(0, x), top: Math.max(0, y) });
        schedule();
      })
      .catch(() => undefined);
  };

  const pointer = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left - HEADERS.width,
      y: event.clientY - rect.top - HEADERS.height,
    };
  };

  const hit = (event: PointerEvent) => {
    if (!grid) return;
    const { x, y } = pointer(event);
    const frame = painted?.frame;
    // The strip a scrolled frame has not painted yet has no cells to hit.
    if (
      frame &&
      ((x >= frame.frozen.width && x < frame.frozen.width + frame.viewport.x - drawn.x) ||
        (y >= frame.frozen.height && y < frame.frozen.height + frame.viewport.y - drawn.y))
    )
      return;
    const cell = cellAtPoint(
      grid,
      Math.max(0, Math.min(x, root.clientWidth - HEADERS.width - 1)),
      Math.max(0, Math.min(y, root.clientHeight - HEADERS.height - 1)),
    );
    return cell ? { cell, x, y } : undefined;
  };

  const resizeHit = (event: PointerEvent): Resizing | undefined => {
    if (!grid || resizingPending) return;
    const { x, y } = pointer(event);
    const axis = x >= 0 && y < 0 ? "column" : y >= 0 && x < 0 ? "row" : undefined;
    if (!axis) return;
    const offsets = axis === "column" ? grid.colOffsets : grid.rowOffsets;
    const indices = axis === "column" ? grid.colIndices : grid.rowIndices;
    const start = axis === "column" ? grid.startCol : grid.startRow;
    const point = axis === "column" ? x : y;
    for (let i = 1; i < offsets.length; i++) {
      const edge = offsets[i] ?? 0;
      const size = edge - (offsets[i - 1] ?? 0);
      if (edge > 0 && size > 0 && Math.abs(point - edge) <= 4)
        return {
          axis,
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          index: trackIndex(start, indices, i - 1),
          start: axis === "column" ? event.clientX : event.clientY,
          delta: 0,
          edge,
        };
    }
    return undefined;
  };

  const pointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || resizingPending || resizing) return;
    const rect = root.getBoundingClientRect();
    // Native scrollbars sit outside the client box; their presses belong to the browser.
    if (
      event.clientX >= rect.left + root.clientWidth ||
      event.clientY >= rect.top + root.clientHeight
    )
      return;
    const track = resizeHit(event);
    if (track) {
      event.preventDefault();
      root.focus({ preventScroll: true });
      root.setPointerCapture(event.pointerId);
      resizing = track;
      pressed = undefined;
      schedule();
      return;
    }
    const found = hit(event);
    if (!found) return;
    root.focus({ preventScroll: true });
    root.setPointerCapture(event.pointerId);
    drag = true;
    header = found.x < 0 ? (found.y < 0 ? "all" : "row") : found.y < 0 ? "column" : undefined;
    pressed = header || event.shiftKey ? undefined : found.cell;
    if (header === "all")
      select({ anchor: { row: LAST_CELL.row, col: LAST_CELL.col }, focus: { row: 0, col: 0 } });
    else if (header === "row")
      select({
        anchor: { row: found.cell.row, col: LAST_CELL.col },
        focus: { row: found.cell.row, col: 0 },
      });
    else if (header === "column")
      select({
        anchor: { row: LAST_CELL.row, col: found.cell.col },
        focus: { row: 0, col: found.cell.col },
      });
    else
      select(
        event.shiftKey
          ? extendSelection(selection, found.cell, layout.merges)
          : selectCell(found.cell, layout.merges, layout.hidden),
      );
  };

  const pointerMove = (event: PointerEvent) => {
    if (resizing) {
      if (!isPressMove(resizing, event)) return;
      const point = resizing.axis === "column" ? event.clientX : event.clientY;
      resizing.delta = Math.round(point - resizing.start);
      schedule();
      return;
    }
    const hovered = resizeHit(event);
    root.style.cursor = hovered ? (hovered.axis === "column" ? "col-resize" : "row-resize") : "";
    if (!drag) return;
    const found = hit(event);
    if (found && header !== "all")
      select(
        (header
          ? extendTo
          : (from: Selection, cell: CellAddr) => extendSelection(from, cell, layout.merges))(
          selection,
          {
            row: header === "column" ? 0 : found.cell.row,
            col: header === "row" ? 0 : found.cell.col,
          },
        ),
      );
  };

  const finishResize = (event: PointerEvent, track: Resizing) => {
    resizing = undefined;
    root.style.cursor = "";
    root.releasePointerCapture(event.pointerId);
    schedule();
    if (track.delta === 0) return;
    resizingPending = true;
    setNotice(m(msg("Resizing preview...")));
    void engine
      .call(
        "resize",
        { sheet, axis: track.axis, index: track.index, delta: track.delta },
        { signal: controller.signal },
      )
      .then((next) => {
        if (controller.signal.aborted) return;
        setNotice("");
        info = next.info;
        chartWidth = next.chartWidth;
        chartHeight = next.chartHeight;
        painted?.frame.bitmap.close();
        painted = undefined;
        grid = undefined;
        sent += 1;
        received = sent;
        requested = "";
        end = undefined;
        schedule();
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setNotice(m(msg("This row or column could not be resized.")));
      })
      .finally(() => {
        resizingPending = false;
      });
  };

  /** Whether the cell held a link to follow. */
  const followLink = (selected: CellAddr) => {
    const merge = layout.merges.find((item) => contains(item, selected));
    const cell = merge ? { row: merge.top, col: merge.left } : selected;
    // A keyboard selection can be off the painted frame or ahead of its repaint, so the sheet's
    // own links back it up.
    const link =
      painted?.frame.hyperlinks.find((item) => contains(item, cell)) ??
      layout.hyperlinks.find((item) => contains(item, cell));
    if (!link) return false;
    const url = safeExternalHyperlink(link);
    const safe = url && externalUrl(url);
    if (safe) {
      window.open(safe, "_blank", "noopener,noreferrer");
      return true;
    }
    const internal = link.location && parseHyperlinkLocation(link.location, sheetName);
    if (!internal) return false;
    if (internal.sheetName.toLowerCase() !== sheetName.toLowerCase())
      options.navigate(internal.sheetName, { row: internal.row, col: internal.col });
    else {
      select(selectCell({ row: internal.row, col: internal.col }, layout.merges, layout.hidden));
      reveal();
    }
    return true;
  };

  const pointerUp = (event: PointerEvent) => {
    if (resizing) {
      if (event.pointerId === resizing.pointerId) finishResize(event, resizing);
      return;
    }
    drag = false;
    const start = pressed;
    pressed = undefined;
    const found = hit(event);
    if (!found || !start || found.cell.row !== start.row || found.cell.col !== start.col) return;
    followLink(found.cell);
  };

  const copy = () => {
    const cells = copyRange(selection, layout.merges, layout.used);
    if (!cells) {
      setNotice(m(msg("Select fewer than 200,000 cells to copy.")));
      return;
    }
    void engine
      .call("copy", { sheet, range: cells }, { signal: controller.signal })
      .then((text) => {
        if (text === undefined) throw new Error("No cells");
        return writeClipboardText(text);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setNotice(m(msg("The selected cells could not be copied.")));
      });
  };

  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape" && (resizing || event.repeat)) {
      event.preventDefault();
      event.stopPropagation();
      if (!resizing) return;
      root.releasePointerCapture(resizing.pointerId);
      resizing = undefined;
      root.style.cursor = "";
      schedule();
      return;
    }
    if (event.key === "Tab" || event.altKey || event.isComposing) return;
    const command = event.ctrlKey || event.metaKey;
    if (
      event.key === "Enter" &&
      !command &&
      !event.shiftKey &&
      !event.repeat &&
      selection.anchor.row === selection.focus.row &&
      selection.anchor.col === selection.focus.col &&
      followLink(selection.focus)
    ) {
      event.preventDefault();
      return;
    }
    if (isSheetCopyKey(event)) {
      event.preventDefault();
      copy();
      return;
    }
    const limits = {
      rows: Math.max((layout.used?.bottom ?? 0) + 1, selection.focus.row + 1),
      cols: Math.max((layout.used?.right ?? 0) + 1, selection.focus.col + 1),
      rowsPerPage: Math.max(1, Math.floor((root.clientHeight - HEADERS.height) / 20)),
    };
    const action = selectionKeyReducer(selection, sheetSelectionKey(event), limits);
    if (action.type !== "move") return;
    event.preventDefault();
    const jump =
      command && event.key !== "Enter" && event.key !== "PageDown" && event.key !== "PageUp";
    select(
      skipHidden(
        selection.focus,
        settleMerges(selection, action.selection, layout.merges, layout.hidden, !jump),
        layout.hidden,
        layout.merges,
        jump ? { row: limits.rows - 1, col: limits.cols - 1 } : undefined,
      ),
    );
    reveal();
  };

  const cancel = (event: PointerEvent) => {
    if (resizing && event.pointerId !== resizing.pointerId) return;
    drag = false;
    pressed = undefined;
    resizing = undefined;
    root.style.cursor = "";
    schedule();
  };

  const leave = () => {
    if (!drag && !resizing) root.style.cursor = "";
  };

  root.addEventListener("scroll", schedule);
  root.addEventListener("keydown", key);
  root.addEventListener("pointerdown", pointerDown);
  root.addEventListener("pointermove", pointerMove);
  root.addEventListener("pointerup", pointerUp);
  root.addEventListener("pointercancel", cancel);
  root.addEventListener("lostpointercapture", cancel);
  root.addEventListener("pointerleave", leave);
  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  window.addEventListener("resize", schedule);
  resizeArea();
  root.scrollTo({ left, top });
  if (initialCell) reveal();
  if (options.initialFocus) root.focus({ preventScroll: true });
  read();
  schedule();
  return {
    sheet,
    kept: () => ({ x: root.scrollLeft, y: root.scrollTop, selection }),
    close: () => {
      controller.abort();
      readController?.abort();
      revealController?.abort();
      cancelAnimationFrame(raf);
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      painted?.frame.bitmap.close();
      root.remove();
    },
  };
}

type Resume = {
  readonly sheet: number;
  readonly target?: CellAddr | undefined;
  readonly notice?: string | undefined;
};

/** The calls a workbook needs to open and switch sheets, so a test can stand in for the worker. */
export type WorkbookEngine = {
  readonly open: (
    bytes: ArrayBuffer,
    view: WorkbookView,
    signal: AbortSignal,
  ) => Promise<SheetMethods["open"]["output"]>;
  readonly show: (sheet: number, signal: AbortSignal) => Promise<SheetLayout>;
  readonly failed: () => boolean;
  readonly close: () => void;
};

/**
 * The workbook's worker and its sheet switches. A switch that stopped the worker reopens the
 * workbook in a new one, on the sheet to show, so the other sheets still open.
 */
/** Cmd/Ctrl+C alone copies the selection; Shift, Alt and IME composition leave the key alone. */
export const isSheetCopyKey = (
  event: Pick<
    KeyboardEvent,
    "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing"
  > &
    Pick<ShortcutEventLike, "code">,
) =>
  (event.ctrlKey || event.metaKey) &&
  !event.shiftKey &&
  !event.altKey &&
  !event.isComposing &&
  resolveEventKeys(event).has("c");

export function openWorkbook<E extends WorkbookEngine>(options: {
  readonly start: () => E;
  readonly bytes: ArrayBuffer;
  readonly view: WorkbookView;
  readonly m: M;
  readonly signal: AbortSignal;
  readonly opened: (tabs: ReadonlyArray<SheetTab>) => void;
  readonly showLayout: (
    engine: E,
    layout: SheetLayout,
    target: CellAddr | undefined,
    selection: Selection | undefined,
  ) => void;
  /** Where the reader has scrolled and selected `sheet`, while it is still on screen. */
  readonly keptOf: (
    sheet: number,
  ) => { readonly x: number; readonly y: number; readonly selection: Selection } | undefined;
  readonly notice: (text: string) => void;
  readonly fail: (cause: unknown) => void;
}) {
  const { m, signal } = options;
  let engine = options.start();
  let opening = new AbortController();
  let picking: AbortController | null = null;
  let active = -1;
  let tabsShown = false;
  let reopening = false;

  const open = (resume: Resume | undefined) => {
    const current = engine;
    const request = opening;
    const bytes = options.bytes.slice(0);
    const live = () => !signal.aborted && !request.signal.aborted;
    void current
      .open(bytes, options.view, request.signal)
      .then(async (opened) => {
        if (!live()) return;
        if (!opened) throw new Error(m(msg("This workbook has no visible sheets.")));
        let layout = opened.layout;
        let target = resume?.target;
        let notice = resume?.notice ?? "";
        if (resume !== undefined && resume.sheet !== layout.info.activeSheet) {
          const shown = await current.show(resume.sheet, request.signal).catch(() => undefined);
          if (!live()) return;
          if (shown !== undefined) layout = shown;
          else {
            target = undefined;
            notice = m(msg("This sheet could not be opened."));
            // The new worker stopped too: reopen once more on its default sheet, which needs no switch.
            if (current.failed()) {
              restart({ sheet: opened.layout.info.activeSheet, notice });
              return;
            }
          }
        }
        // A reopened workbook keeps the sheet still on screen where the reader has scrolled and selected it.
        const kept = resume && !target ? options.keptOf(layout.info.activeSheet) : undefined;
        if (kept)
          layout = {
            ...layout,
            info: { ...layout.info, initialScrollX: kept.x, initialScrollY: kept.y },
          };
        reopening = false;
        if (!tabsShown) {
          tabsShown = true;
          options.opened(opened.tabs);
        }
        active = layout.info.activeSheet;
        options.showLayout(current, layout, target, kept?.selection);
        options.notice(notice);
      })
      .catch((cause: unknown) => {
        if (live()) options.fail(cause);
      });
  };

  const restart = (resume: Resume) => {
    opening.abort();
    engine.close();
    opening = new AbortController();
    engine = options.start();
    reopening = true;
    open(resume);
  };

  const show = (sheet: number, target?: CellAddr) => {
    picking?.abort();
    options.notice("");
    // A stopped worker is being replaced: the latest selection is where it reopens.
    if (engine.failed() || reopening) return restart({ sheet, target });
    if (sheet === active) return;
    const current = engine;
    const request = new AbortController();
    picking = request;
    void current
      .show(sheet, request.signal)
      .then((layout) => {
        if (request.signal.aborted) return;
        active = layout.info.activeSheet;
        options.showLayout(current, layout, target, undefined);
      })
      .catch(() => {
        if (request.signal.aborted || signal.aborted) return;
        const notice = m(msg("This sheet could not be opened."));
        options.notice(notice);
        if (current.failed()) restart({ sheet: active, notice });
      });
  };

  open(undefined);
  return {
    show,
    close: () => {
      opening.abort();
      picking?.abort();
      engine.close();
    },
  };
}

/** The sheet tab a key moves to from `current`, or -1; modified keys stay with the browser. */
export const sheetTabFor = (
  event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing">,
  current: number,
  count: number,
) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing)
    return -1;
  return event.key === "ArrowRight"
    ? (current + 1) % count
    : event.key === "ArrowLeft"
      ? (current + count - 1) % count
      : event.key === "Home"
        ? 0
        : event.key === "End"
          ? count - 1
          : -1;
};

/** apps/web's Spreadsheet: the workbook worker's sheets as scrolling grids, with sheet tabs. */
export function mountSpreadsheet(
  node: HTMLElement,
  bytes: ArrayBuffer,
  view: WorkbookView,
  m: M,
  callbacks: RendererCallbacks,
): Renderer {
  const controller = new AbortController();
  const fail = (cause: unknown) => {
    if (!controller.signal.aborted) callbacks.error(cause);
  };
  const surface = make("div", "flex min-h-0 flex-1 flex-col");
  const notice = make(
    "div",
    "shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground",
  );
  notice.setAttribute("role", "status");
  notice.hidden = true;
  const gridSlot = make("div", "relative flex min-h-0 flex-1");
  const status = make(
    "div",
    "absolute inset-x-3 bottom-3 rounded-md bg-background p-2 text-xs text-foreground shadow-md",
  );
  status.setAttribute("role", "status");
  status.hidden = true;
  const tablist = make(
    "div",
    "flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-t border-border px-2",
  );
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", m(msg("Sheets")));
  surface.append(notice, gridSlot, tablist);
  node.append(surface);

  let shownGrid: ReturnType<typeof mountGrid> | undefined;
  let tabs: ReadonlyArray<SheetTab> = [];
  const buttons: Array<HTMLButtonElement> = [];

  const setStatus = (text: string) => {
    status.textContent = text;
    status.hidden = text.length === 0;
  };

  const workbook = openWorkbook({
    start: () => {
      const engine: Engine = createWorkerClient<SheetMethods>(
        new Worker(
          new URL(
            "../../../../../web/src/components/files/office/spreadsheet.worker.ts",
            import.meta.url,
          ),
          { type: "module" },
        ),
        // A timed-out call fails on its own; the workbook reopens in a new worker.
        (cause) => {
          if (!(isEngineError(cause) && cause.code === "office-timeout")) fail(cause);
        },
      );
      return {
        engine,
        open: (input, workbookView, signal) =>
          engine.call("open", { bytes: input, view: workbookView }, { transfer: [input], signal }),
        show: (sheet, signal) => engine.call("show", { sheet }, { signal }),
        failed: engine.failed,
        close: engine.close,
      };
    },
    bytes,
    view,
    m,
    signal: controller.signal,
    opened: (opened) => {
      tabs = opened;
      for (const tab of tabs) {
        const button = make(
          "button",
          "h-7 shrink-0 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-accent aria-selected:bg-accent aria-selected:text-foreground forced-colors:aria-selected:outline-2 forced-colors:aria-selected:outline-solid forced-colors:aria-selected:-outline-offset-2 forced-colors:aria-selected:focus-visible:outline-4 forced-colors:aria-selected:focus-visible:-outline-offset-4",
        );
        button.type = "button";
        button.setAttribute("role", "tab");
        button.textContent = tab.name;
        button.addEventListener("click", () => workbook.show(tab.index));
        buttons.push(button);
        tablist.append(button);
      }
      callbacks.opened(
        m(
          msg`${plural({ count: tabs.length }, { one: part`${{ count: tabs.length }} sheet`, other: part`${{ count: tabs.length }} sheets` })}`,
        ),
      );
    },
    showLayout: ({ engine }, layout, target, selection) => {
      const active = gridSlot.ownerDocument.activeElement;
      const focusGrid = target !== undefined && active !== null && gridSlot.contains(active);
      shownGrid?.close();
      setStatus("");
      shownGrid = mountGrid(gridSlot, engine, layout, {
        m,
        setNotice: setStatus,
        initialCell: target,
        initialSelection: selection,
        initialFocus: focusGrid,
        navigate: (name, cell) => {
          const tab = tabs.find((item) => item.name.toLowerCase() === name.toLowerCase());
          if (tab) workbook.show(tab.index, cell);
        },
      });
      gridSlot.append(status);
      tabs.forEach((tab, position) => {
        const button = buttons[position];
        if (!button) return;
        const selected = tab.index === layout.info.activeSheet;
        button.setAttribute("aria-selected", String(selected));
        button.tabIndex = selected ? 0 : -1;
      });
    },
    keptOf: (sheet) => (shownGrid?.sheet === sheet ? shownGrid.kept() : undefined),
    notice: (text) => {
      notice.textContent = text;
      notice.hidden = text.length === 0;
    },
    fail,
  });

  tablist.addEventListener("keydown", (event) => {
    const current = buttons.findIndex((button) => button === event.target);
    const next = sheetTabFor(event, current, tabs.length);
    if (next < 0) return;
    event.preventDefault();
    const tab = tabs[next];
    if (tab) workbook.show(tab.index);
    buttons[next]?.focus();
  });

  return {
    scrollTo: () => {},
    close: () => {
      controller.abort();
      shownGrid?.close();
      workbook.close();
      surface.remove();
    },
  };
}
