import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { Renderer, RendererCallbacks } from "./pages.ts";
import { createWorkerClient, isEngineError, type Method } from "./workerClient.ts";

// apps/web's Spreadsheet, without selection, copy, links or track resizing: its workbook worker
// paints the visible cells; this window scrolls, draws the headers and switches sheets.

export type WorkbookView = {
  readonly digitWidth: number;
  readonly themeFonts: { readonly major: string; readonly minor: string };
};

type GridMeta = {
  readonly startRow: number;
  readonly startCol: number;
  readonly rowIndices?: ReadonlyArray<number>;
  readonly colIndices?: ReadonlyArray<number>;
  readonly rowOffsets: ReadonlyArray<number>;
  readonly colOffsets: ReadonlyArray<number>;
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

type SheetLayout = {
  readonly info: SheetInfo;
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
  readonly frozen: { readonly width: number; readonly height: number };
  readonly end: { readonly x: number; readonly y: number } | undefined;
};

type SheetMethods = {
  readonly open: Method<
    { readonly bytes: ArrayBuffer; readonly view: WorkbookView },
    { readonly tabs: ReadonlyArray<SheetTab>; readonly layout: SheetLayout } | undefined
  >;
  readonly show: Method<{ readonly sheet: number }, SheetLayout>;
  readonly frame: Method<FrameRequest, Frame | undefined>;
};

type Painted = { readonly request: FrameRequest; readonly frame: Frame };

const COLOURS = { header: "#f5f5f5", label: "#5c5c5c", line: "#d4d4d4", edge: "#bdbdbd" };
const HEADERS = { width: 44, height: 20 };
const LAST_CELL = { row: 1048575, col: 16383 };

const columnName = (index: number): string =>
  (index < 26 ? "" : columnName(Math.floor(index / 26) - 1)) +
  String.fromCharCode(65 + (index % 26));

const trackIndex = (start: number, indices: ReadonlyArray<number> | undefined, position: number) =>
  indices?.[position] ?? start + position;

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

const line = (
  context: CanvasRenderingContext2D,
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

/** apps/web's `paintHeaders`: column letters and row numbers beside the cells. */
function paintHeaders(
  context: CanvasRenderingContext2D,
  grid: GridMeta,
  input: { readonly ratio: number; readonly width: number; readonly height: number },
) {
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
    clip: Viewport,
  ) => {
    if (width <= 0 || height <= 0) return;
    const columns = y === 0;
    context.save();
    context.beginPath();
    context.rect(clip.x, clip.y, clip.width, clip.height);
    context.clip();
    if (columns ? context.measureText(label).width + 2 <= width : height >= 9) {
      context.fillStyle = COLOURS.label;
      context.fillText(label, x + width / 2, y + height / 2 + 0.5);
    }
    context.restore();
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
  };
  grid.colOffsets.slice(0, -1).forEach((offset, position) => {
    const width = (grid.colOffsets[position + 1] ?? offset) - offset;
    header(
      HEADERS.width + offset,
      0,
      width,
      HEADERS.height,
      columnName(trackIndex(grid.startCol, grid.colIndices, position)),
      { x: HEADERS.width, y: 0, width: input.width - HEADERS.width, height: HEADERS.height },
    );
  });
  grid.rowOffsets.slice(0, -1).forEach((offset, position) => {
    const height = (grid.rowOffsets[position + 1] ?? offset) - offset;
    header(
      0,
      HEADERS.height + offset,
      HEADERS.width,
      height,
      String(trackIndex(grid.startRow, grid.rowIndices, position) + 1),
      { x: 0, y: HEADERS.height, width: HEADERS.width, height: input.height - HEADERS.height },
    );
  });
  line(context, COLOURS.edge, 0, HEADERS.height, input.width, HEADERS.height);
  line(context, COLOURS.edge, HEADERS.width, 0, HEADERS.width, input.height);
  context.restore();
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "") => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
};

/** One sheet's scrolling grid; returns its cleanup. */
function mountGrid(
  parent: HTMLElement,
  engine: ReturnType<typeof createWorkerClient<SheetMethods>>,
  layout: SheetLayout,
  m: MFunctionType,
  setNotice: (text: string) => void,
) {
  const controller = new AbortController();
  const info = layout.info;
  const sheet = info.activeSheet;
  const frozen = { rows: info.frozenRows, cols: info.frozenCols };
  // The sheet is white in every theme, so its scrollbars keep the light theme's thumb.
  const root = make(
    "div",
    "relative min-h-0 min-w-0 flex-1 select-none overflow-auto bg-white scheme-light outline-none [--app-scrollbar-thumb-hover:rgb(191_191_191)] [--app-scrollbar-thumb:rgb(217_217_217)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
  );
  root.dir = "ltr";
  root.tabIndex = 0;
  root.setAttribute("role", "grid");
  root.setAttribute("aria-label", info.sheetNames[sheet] ?? "");
  root.setAttribute("aria-readonly", "true");
  root.setAttribute("aria-rowcount", String(LAST_CELL.row + 1));
  root.setAttribute("aria-colcount", String(LAST_CELL.col + 1));
  const space = make("div", "pointer-events-none absolute left-0 top-0");
  space.setAttribute("aria-hidden", "true");
  const sticky = make("div", "sticky left-0 top-0 h-0 w-0");
  sticky.setAttribute("aria-hidden", "true");
  const canvas = make("canvas", "absolute left-0 top-0 block");
  sticky.append(canvas);
  root.append(space, sticky);
  parent.append(root);
  const context = canvas.getContext("2d");

  let painted: Painted | undefined;
  let end: { readonly x: number; readonly y: number } | undefined;
  let left = info.initialScrollX;
  let top = info.initialScrollY;
  let raf = 0;
  let requested = "";
  let sent = 0;
  let received = 0;

  const resizeArea = () => {
    const width = Math.min(
      (end?.x ?? Infinity) + (painted?.frame.frozen.width ?? 0),
      Math.max(info.contentWidth, layout.chartWidth, left + root.clientWidth) + root.clientWidth,
    );
    const height = Math.min(
      (end?.y ?? Infinity) + (painted?.frame.frozen.height ?? 0),
      Math.max(info.contentHeight, layout.chartHeight, top + root.clientHeight) + root.clientHeight,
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
    const ratio = window.devicePixelRatio || 1;
    const width = root.clientWidth;
    const height = root.clientHeight;
    const size = { width: width - HEADERS.width, height: height - HEADERS.height };
    if (size.width <= 0 || size.height <= 0) return;
    left = root.scrollLeft;
    top = root.scrollTop;
    resizeArea();
    const viewport = { x: left, y: top, ...size };
    const drawn = painted ? cachedViewport(painted.frame.viewport, viewport) : viewport;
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
    const grid =
      painted.frame.grid &&
      shiftGrid(painted.frame.grid, frozen, painted.frame.frozen, {
        x: painted.frame.viewport.x - drawn.x,
        y: painted.frame.viewport.y - drawn.y,
      });
    if (grid) paintHeaders(context, grid, { ratio, width, height });
  };

  root.addEventListener("scroll", schedule);
  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  window.addEventListener("resize", schedule);
  resizeArea();
  root.scrollTo({ left, top });
  schedule();
  return () => {
    controller.abort();
    cancelAnimationFrame(raf);
    resize.disconnect();
    window.removeEventListener("resize", schedule);
    painted?.frame.bitmap.close();
    root.remove();
  };
}

/** apps/web's Spreadsheet: the workbook worker's sheets as scrolling grids, with sheet tabs. */
export function mountSpreadsheet(
  node: HTMLElement,
  bytes: ArrayBuffer,
  view: WorkbookView,
  m: MFunctionType,
  callbacks: RendererCallbacks,
): Renderer {
  const controller = new AbortController();
  const fail = (cause: unknown) => {
    if (!controller.signal.aborted) callbacks.error(cause);
  };
  const worker = new Worker(
    new URL(
      "../../../../../web/src/components/files/office/spreadsheet.worker.ts",
      import.meta.url,
    ),
    { type: "module" },
  );
  const engine = createWorkerClient<SheetMethods>(worker, fail);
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

  let closeGrid = () => {};
  let active = -1;
  let picking: AbortController | null = null;
  let tabs: ReadonlyArray<SheetTab> = [];
  const buttons: Array<HTMLButtonElement> = [];

  const setStatus = (text: string) => {
    status.textContent = text;
    status.hidden = text.length === 0;
  };

  const showLayout = (layout: SheetLayout) => {
    closeGrid();
    active = layout.info.activeSheet;
    setStatus("");
    closeGrid = mountGrid(gridSlot, engine, layout, m, setStatus);
    gridSlot.append(status);
    tabs.forEach((tab, position) => {
      const button = buttons[position];
      if (!button) return;
      const selected = tab.index === active;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
  };

  const show = (sheet: number) => {
    picking?.abort();
    notice.hidden = true;
    if (sheet === active) return;
    const request = new AbortController();
    picking = request;
    void engine
      .call("show", { sheet }, { signal: request.signal })
      .then((layout) => {
        if (!request.signal.aborted) showLayout(layout);
      })
      .catch(() => {
        if (request.signal.aborted) return;
        notice.textContent = m(msg("This sheet could not be opened."));
        notice.hidden = false;
      });
  };

  tablist.addEventListener("keydown", (event) => {
    const current = buttons.findIndex((button) => button === event.target);
    const count = tabs.length;
    const next =
      event.key === "ArrowRight"
        ? (current + 1) % count
        : event.key === "ArrowLeft"
          ? (current + count - 1) % count
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    const tab = tabs[next];
    if (tab) show(tab.index);
    buttons[next]?.focus();
  });

  const buffer = bytes.slice(0);
  void engine
    .call("open", { bytes: buffer, view }, { transfer: [buffer], signal: controller.signal })
    .then((opened) => {
      if (controller.signal.aborted) return;
      if (!opened) throw new Error(m(msg("This workbook has no visible sheets.")));
      tabs = opened.tabs;
      for (const tab of tabs) {
        const button = make(
          "button",
          "h-7 shrink-0 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-accent aria-selected:bg-accent aria-selected:text-foreground",
        );
        button.type = "button";
        button.setAttribute("role", "tab");
        button.textContent = tab.name;
        button.addEventListener("click", () => show(tab.index));
        buttons.push(button);
        tablist.append(button);
      }
      showLayout(opened.layout);
      callbacks.opened(
        m(
          msg("{count, plural, one {{count} sheet} other {{count} sheets}}", {
            count: tabs.length,
          }),
        ),
      );
    })
    .catch(fail);

  return {
    scrollTo: () => {},
    close: () => {
      controller.abort();
      picking?.abort();
      closeGrid();
      engine.close();
      surface.remove();
    },
  };
}
