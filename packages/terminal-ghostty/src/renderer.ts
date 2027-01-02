import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "@t3tools/contracts/terminal";
import {
  GHOSTTY_CELL_WIDE,
  ghosttyColorsEqual,
  type GhosttyCell,
  type GhosttyColor,
  type GhosttySnapshot,
} from "./core";

export interface GhosttyCellMetrics {
  readonly width: number;
  readonly height: number;
  readonly baseline: number;
}

export interface GhosttyCellRange {
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

const DEFAULT_SELECTION_BACKGROUND = "rgba(72, 122, 191, 0.35)";
const POWERLINE_LINE_WIDTH = 1;

type CellPoint = readonly [x: number, y: number];
type PowerlineShape =
  | { readonly kind: "fill"; readonly points: readonly CellPoint[] }
  | { readonly kind: "stroke"; readonly points: readonly CellPoint[] }
  | { readonly kind: "cap"; readonly flatEdge: "left" | "right"; readonly filled: boolean }
  | { readonly kind: "rects"; readonly rects: readonly CellRect[] };
type CellRect = readonly [x0: number, y0: number, x1: number, y1: number];

const UPPER_LEFT: CellRect = [0, 0, 0.5, 0.5];
const UPPER_RIGHT: CellRect = [0.5, 0, 1, 0.5];
const LOWER_LEFT: CellRect = [0, 0.5, 0.5, 1];
const LOWER_RIGHT: CellRect = [0.5, 0.5, 1, 1];
const eighths = [1, 2, 3, 4, 5, 6, 7] as const;
const DEVICE_PIXEL_EPSILON = 1e-6;
// Box drawing (U+2500–U+257F): weight (0 none, 1 light, 2 heavy) of the line from the cell's
// center to its top, right, bottom and left edge. "-" marks dashed, double and diagonal lines,
// which stay font glyphs.
const BOX_ARMS =
  "0101 0202 1010 2020 - - - - - - - - 0110 0210 0120 0220 0011 0012 0021 0022 1100 1200 2100 2200 1001 1002 2001 2002 1110 1210 2110 1120 2120 2210 1220 2220 1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212 0121 0122 0221 0222 1101 1102 1201 1202 2101 2102 2201 2202 1111 1112 1211 1212 2111 1121 2121 2112 2211 1122 1221 2212 1222 2122 2221 2222 - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - 0110 0011 1001 1100 - - - 0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010";
type BoxGlyph = { readonly arms: readonly number[]; readonly rounded: boolean };
const BOX_GLYPHS = new Map<string, BoxGlyph>();
for (const [index, arms] of BOX_ARMS.split(" ").entries()) {
  const rounded = index >= 0x6d && index <= 0x70;
  if (arms !== "-")
    BOX_GLYPHS.set(String.fromCharCode(0x2500 + index), { arms: [...arms].map(Number), rounded });
}

// prettier-ignore
const POWERLINE_SHAPES: ReadonlyMap<string, PowerlineShape> = new Map<string, PowerlineShape>([
  ["\ue0b0", { kind: "fill", points: [[0, 0], [1, 0.5], [0, 1]] }],
  ["\ue0b1", { kind: "stroke", points: [[0, 0], [1, 0.5], [0, 1]] }],
  ["\ue0b2", { kind: "fill", points: [[1, 0], [0, 0.5], [1, 1]] }],
  ["\ue0b3", { kind: "stroke", points: [[1, 0], [0, 0.5], [1, 1]] }],
  ["\ue0b4", { kind: "cap", flatEdge: "left", filled: true }],
  ["\ue0b5", { kind: "cap", flatEdge: "left", filled: false }],
  ["\ue0b6", { kind: "cap", flatEdge: "right", filled: true }],
  ["\ue0b7", { kind: "cap", flatEdge: "right", filled: false }],
  ["\ue0b8", { kind: "fill", points: [[0, 0], [1, 1], [0, 1]] }],
  ["\ue0b9", { kind: "stroke", points: [[0, 0], [1, 1]] }],
  ["\ue0ba", { kind: "fill", points: [[1, 0], [1, 1], [0, 1]] }],
  ["\ue0bb", { kind: "stroke", points: [[1, 0], [0, 1]] }],
  ["\ue0bc", { kind: "fill", points: [[0, 0], [1, 0], [0, 1]] }],
  ["\ue0bd", { kind: "stroke", points: [[1, 0], [0, 1]] }],
  ["\ue0be", { kind: "fill", points: [[0, 0], [1, 0], [1, 1]] }],
  ["\ue0bf", { kind: "stroke", points: [[0, 0], [1, 1]] }],
  // Block elements (U+2580–U+2595, without the shades) fill exact fractions of the cell.
  ["\u2580", { kind: "rects", rects: [[0, 0, 1, 0.5]] }],
  ...eighths.map((n): [string, PowerlineShape] => [String.fromCharCode(0x2580 + n), { kind: "rects", rects: [[0, 1 - n / 8, 1, 1]] }]),
  ["\u2588", { kind: "rects", rects: [[0, 0, 1, 1]] }],
  ...eighths.map((n): [string, PowerlineShape] => [String.fromCharCode(0x2590 - n), { kind: "rects", rects: [[0, 0, n / 8, 1]] }]),
  ["\u2590", { kind: "rects", rects: [[0.5, 0, 1, 1]] }],
  ["\u2594", { kind: "rects", rects: [[0, 0, 1, 0.125]] }],
  ["\u2595", { kind: "rects", rects: [[0.875, 0, 1, 1]] }],
  ["\u2596", { kind: "rects", rects: [LOWER_LEFT] }],
  ["\u2597", { kind: "rects", rects: [LOWER_RIGHT] }],
  ["\u2598", { kind: "rects", rects: [UPPER_LEFT] }],
  ["\u2599", { kind: "rects", rects: [UPPER_LEFT, LOWER_LEFT, LOWER_RIGHT] }],
  ["\u259a", { kind: "rects", rects: [UPPER_LEFT, LOWER_RIGHT] }],
  ["\u259b", { kind: "rects", rects: [UPPER_LEFT, UPPER_RIGHT, LOWER_LEFT] }],
  ["\u259c", { kind: "rects", rects: [UPPER_LEFT, UPPER_RIGHT, LOWER_RIGHT] }],
  ["\u259d", { kind: "rects", rects: [UPPER_RIGHT] }],
  ["\u259e", { kind: "rects", rects: [UPPER_RIGHT, LOWER_LEFT] }],
  ["\u259f", { kind: "rects", rects: [UPPER_RIGHT, LOWER_LEFT, LOWER_RIGHT] }],
]);

export function cssColor(color: GhosttyColor): string {
  return `rgb(${color.r}, ${color.g}, ${color.b})`;
}

function sameTextStyle(left: GhosttyCell, right: GhosttyCell): boolean {
  // Selection only tints the background; splitting text runs shifts glyph spacing when advances differ from cell width.
  return (
    ghosttyColorsEqual(left.foreground, right.foreground) &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.invisible === right.invisible
  );
}

// Fonts inset or scale these glyphs, and a font's block glyph is shorter than the row, leaving
// gaps where they should meet the neighboring cells. Draw them from the cell's edges, as Ghostty does.
function drawPowerlineShape(
  context: CanvasRenderingContext2D,
  shape: PowerlineShape,
  color: string,
  left: number,
  top: number,
  width: number,
  height: number,
  seamOverlap: number,
): void {
  if (shape.kind === "rects") {
    // Snap outward to whole device pixels so adjacent blocks overlap instead of leaving a seam.
    // Row edges are already device-pixel aligned, so a block never reaches into the row above,
    // which a redraw of only its own row would leave behind. The epsilon absorbs the float error
    // of the CSS-to-device round trip, which would otherwise push an aligned edge one pixel out.
    const { a: scaleX, d: scaleY } = context.getTransform();
    const snapStart = (value: number, scale: number) =>
      Math.floor(value * scale + DEVICE_PIXEL_EPSILON) / scale;
    const snapEnd = (value: number, scale: number) =>
      Math.ceil(value * scale - DEVICE_PIXEL_EPSILON) / scale;
    context.fillStyle = color;
    for (const [x0, y0, x1, y1] of shape.rects) {
      const rectLeft = snapStart(left + x0 * width, scaleX);
      const rectTop = snapStart(top + y0 * height, scaleY);
      context.fillRect(
        rectLeft,
        rectTop,
        snapEnd(left + x1 * width, scaleX) - rectLeft,
        snapEnd(top + y1 * height, scaleY) - rectTop,
      );
    }
    return;
  }
  const filled = shape.kind === "fill" || (shape.kind === "cap" && shape.filled);
  context.save();
  if (!filled) {
    context.beginPath();
    context.rect(left, top, width, height);
    context.clip();
  }
  context.beginPath();
  if (shape.kind === "cap") {
    const inset = filled ? 0 : POWERLINE_LINE_WIDTH / 2;
    const [base, start] =
      shape.flatEdge === "left" ? [left, -Math.PI / 2] : [left + width, Math.PI / 2];
    context.ellipse(
      base,
      top + height / 2,
      width - inset,
      height / 2 - inset,
      0,
      start,
      start + Math.PI,
    );
    if (filled) {
      context.closePath();
      // Overlap the segment this cap closes so anti-aliasing at a fractional
      // cell edge does not leave a hairline seam.
      const inward = shape.flatEdge === "left" ? -1 : 1;
      context.rect(Math.min(base, base + inward * seamOverlap), top, seamOverlap, height);
    }
  } else {
    for (const [x, y] of shape.points) context.lineTo(left + x * width, top + y * height);
  }
  if (filled) {
    context.fillStyle = color;
    context.fill();
  } else {
    context.strokeStyle = color;
    context.lineWidth = POWERLINE_LINE_WIDTH;
    context.lineCap = "butt";
    context.stroke();
  }
  context.restore();
}

// Draws in the current fill style, from the cell's edges like the block elements. A line covers
// the same whole device pixels around the center in every cell, so it continues across rows and
// columns. Its weight comes from the unsnapped cell height: snapped rows differ by a device pixel.
function drawBoxGlyph(
  context: CanvasRenderingContext2D,
  glyph: BoxGlyph,
  left: number,
  top: number,
  width: number,
  height: number,
  cellHeight: number,
  { a: scaleX, d: scaleY }: DOMMatrix,
): void {
  const light = Math.max(1, Math.round(cellHeight / 16));
  const band = (center: number, weight: number, scale: number): [number, number] => {
    const size = Math.max(1, Math.round(light * weight * scale));
    const start = Math.round(center * scale - size / 2);
    return [start / scale, (start + size) / scale];
  };
  const across = (weight: number) => band(left + width / 2, weight, scaleX);
  const along = (weight: number) => band(top + height / 2, weight, scaleY);
  const cellLeft = Math.floor(left * scaleX + DEVICE_PIXEL_EPSILON) / scaleX;
  const cellRight = Math.ceil((left + width) * scaleX - DEVICE_PIXEL_EPSILON) / scaleX;
  const [up = 0, right = 0, down = 0, leftArm = 0] = glyph.arms;
  if (glyph.rounded) {
    // A quarter ring from the vertical arm's edge to the horizontal arm's edge.
    const [[x0, x1], [y0, y1]] = [across(1), along(1)];
    const [outerX, innerX] = right ? [x0, x1] : [x1, x0];
    const [outerY, innerY] = up ? [y1, y0] : [y0, y1];
    const [edge, end, radius] = [right ? cellRight : cellLeft, up ? top : top + height, width / 2];
    context.beginPath();
    context.moveTo(outerX, end);
    context.arcTo(outerX, outerY, edge, outerY, radius + (x1 - x0) / 2);
    context.lineTo(edge, outerY);
    context.lineTo(edge, innerY);
    context.arcTo(innerX, innerY, innerX, end, Math.max(0, radius - (x1 - x0) / 2));
    context.lineTo(innerX, end);
    context.fill();
    return;
  }
  const fill = ([x0, x1]: [number, number], [y0, y1]: [number, number]) =>
    context.fillRect(x0, y0, x1 - x0, y1 - y0);
  // A straight line is one rect. Otherwise each arm reaches across the widest line perpendicular
  // to it (or, for half lines, through the center), so junctions close without a spur.
  const reach = Math.max(up, right, down, leftArm);
  const [vertical, horizontal] = [Math.max(up, down) || reach, Math.max(leftArm, right) || reach];
  if (up && up === down) fill(across(up), [top, top + height]);
  else {
    if (up) fill(across(up), [top, along(horizontal)[1]]);
    if (down) fill(across(down), [along(horizontal)[0], top + height]);
  }
  if (leftArm && leftArm === right) fill([cellLeft, cellRight], along(right));
  else {
    if (leftArm) fill([cellLeft, across(vertical)[1]], along(leftArm));
    if (right) fill([across(vertical)[0], cellRight], along(right));
  }
}

function boxGlyph(text: string): BoxGlyph | undefined {
  const code = text.charCodeAt(0);
  return code >= 0x2500 && code <= 0x257f ? BOX_GLYPHS.get(text) : undefined;
}

// Box glyphs are drawn over their text run, so they stay in it as blanks instead of splitting it.
function runText(cells: readonly GhosttyCell[], start: number, end: number): string {
  let text = "";
  for (let index = start; index < end; index += 1) {
    const cellText = cells[index]?.text ?? "";
    text += boxGlyph(cellText) ? " " : cellText;
  }
  return text;
}

// Snapshots decode `wide` only for empty cells, so a wide glyph is known by its spacer tail.
function isWideGlyph(cells: readonly GhosttyCell[], index: number): boolean {
  return cells[index + 1]?.wide === GHOSTTY_CELL_WIDE.spacerTail;
}

// Wide glyphs rarely advance exactly two cells, so each is centred in its own box
// and the narrow text after it restarts at its own column instead of drifting.
function fillGhosttyRunText(
  context: CanvasRenderingContext2D,
  cells: readonly GhosttyCell[],
  start: number,
  end: number,
  left: number,
  baseline: number,
  cellWidth: number,
): void {
  let segment = start;
  while (segment < end) {
    let segmentEnd = segment;
    while (segmentEnd < end && !isWideGlyph(cells, segmentEnd)) segmentEnd += 1;
    if (segmentEnd > segment) {
      context.fillText(
        runText(cells, segment, segmentEnd),
        left + (segment - start) * cellWidth,
        baseline,
        (segmentEnd - segment) * cellWidth,
      );
    }
    if (segmentEnd === end) break;
    context.textAlign = "center";
    context.fillText(
      cells[segmentEnd]?.text ?? "",
      left + (segmentEnd - start + 1) * cellWidth,
      baseline,
      cellWidth * 2,
    );
    context.textAlign = "start";
    segment = segmentEnd + 2;
  }
}

const NO_LINES = { strikethrough: false, overline: false } as const;

// Draws in the current fill style, so a block cursor can redraw them in its text colour.
function fillCellDecorations(
  context: CanvasRenderingContext2D,
  cell: Pick<GhosttyCell, "strikethrough" | "overline">,
  underline: boolean,
  left: number,
  top: number,
  width: number,
  metrics: GhosttyCellMetrics,
): void {
  if (underline) context.fillRect(left, top + metrics.height - 2, width, 1);
  if (cell.strikethrough) {
    context.fillRect(left, top + Math.floor(metrics.height * 0.55), width, 1);
  }
  if (cell.overline) context.fillRect(left, top + 1, width, 1);
}

function fontForCell(cell: GhosttyCell, fontSize: number, fontFamily: string): string {
  const style = cell.italic ? "italic" : "normal";
  const weight = cell.bold ? "700" : "400";
  return `${style} ${weight} ${fontSize}px ${fontFamily}`;
}

export function measureGhosttyCell(
  context: CanvasRenderingContext2D,
  fontSize: number,
  fontFamily: string,
): GhosttyCellMetrics {
  context.font = `normal 400 ${fontSize}px ${fontFamily}`;
  const widthMeasurement = context.measureText("M");
  const verticalMeasurement = context.measureText("Mg");
  const ascent = verticalMeasurement.actualBoundingBoxAscent || fontSize;
  const descent = verticalMeasurement.actualBoundingBoxDescent;
  const glyphHeight = ascent + descent;
  const height = Math.max(1, Math.round(fontSize * 1.35), Math.ceil(glyphHeight));
  return {
    width: Math.max(1, widthMeasurement.width),
    height,
    baseline: Math.round((height - glyphHeight) / 2 + ascent),
  };
}

export function terminalGridSize(
  width: number,
  height: number,
  metrics: GhosttyCellMetrics,
  padding: number,
): { cols: number; rows: number } {
  const cols = Math.floor((width - padding * 2) / metrics.width);
  const rows = Math.floor((height - padding * 2) / metrics.height);
  return {
    cols: Math.min(MAX_TERMINAL_COLS, Math.max(1, cols)),
    rows: Math.min(MAX_TERMINAL_ROWS, Math.max(1, rows)),
  };
}

export function renderGhosttySnapshot(options: {
  readonly context: CanvasRenderingContext2D;
  readonly snapshot: GhosttySnapshot;
  readonly metrics: GhosttyCellMetrics;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly padding: number;
  readonly forceFull: boolean;
  readonly cursorOn: boolean;
  readonly previousCursorY?: number | null;
  readonly focused?: boolean;
  readonly selectionBackground?: string;
  readonly hoveredLinkRange?: GhosttyCellRange | null;
  readonly originY?: number;
}): void {
  const {
    context,
    snapshot,
    metrics,
    fontSize,
    fontFamily,
    padding,
    forceFull,
    cursorOn,
    previousCursorY,
  } = options;
  const focused = options.focused ?? true;
  const selectionBackground = options.selectionBackground ?? DEFAULT_SELECTION_BACKGROUND;
  const hoveredLinkRange = options.hoveredLinkRange ?? null;
  const inHoveredLink = (row: number, column: number) =>
    hoveredLinkRange !== null &&
    row >= hoveredLinkRange.start.y &&
    row <= hoveredLinkRange.end.y &&
    (row > hoveredLinkRange.start.y || column >= hoveredLinkRange.start.x) &&
    (row < hoveredLinkRange.end.y || column <= hoveredLinkRange.end.x);
  const originY = options.originY ?? padding;
  // Rows start on whole device pixels and clear the full canvas width, so repainting
  // a row replaces every pixel the last frame drew in it, including a cursor's edges.
  const transform = context.getTransform();
  const rowTop = (row: number) =>
    Math.round((originY + row * metrics.height) * transform.d) / transform.d;
  const rowWidth = context.canvas.width / transform.a;
  const rowsToDraw = forceFull
    ? Array.from({ length: snapshot.rows }, (_, index) => index)
    : [...snapshot.dirtyRows];
  if (
    previousCursorY !== null &&
    previousCursorY !== undefined &&
    previousCursorY >= 0 &&
    !rowsToDraw.includes(previousCursorY)
  ) {
    rowsToDraw.push(previousCursorY);
  }
  if (snapshot.cursorVisible && snapshot.cursorY >= 0 && !rowsToDraw.includes(snapshot.cursorY)) {
    rowsToDraw.push(snapshot.cursorY);
  }

  if (forceFull) {
    context.save();
    context.resetTransform();
    context.fillStyle = cssColor(snapshot.background);
    context.fillRect(0, 0, context.canvas.width, context.canvas.height);
    context.restore();
  }

  context.textBaseline = "alphabetic";
  // Runs set the font outside their clip state, so it carries over until the style changes.
  const incomingFont = context.font;
  let runBold: boolean | undefined;
  let runItalic: boolean | undefined;
  for (const rowIndex of rowsToDraw) {
    const row = snapshot.rowData[rowIndex];
    if (!row) continue;
    const top = rowTop(rowIndex);
    const height = rowTop(rowIndex + 1) - top;

    context.fillStyle = cssColor(snapshot.background);
    context.fillRect(0, top, rowWidth, height);

    let backgroundStart = 0;
    while (backgroundStart < row.cells.length) {
      const first = row.cells[backgroundStart];
      if (!first) break;
      let backgroundEnd = backgroundStart + 1;
      while (backgroundEnd < row.cells.length) {
        const next = row.cells[backgroundEnd];
        if (
          !next ||
          next.selected !== first.selected ||
          !ghosttyColorsEqual(next.background, first.background)
        ) {
          break;
        }
        backgroundEnd += 1;
      }
      if (first.selected || !ghosttyColorsEqual(first.background, snapshot.background)) {
        const left = padding + backgroundStart * metrics.width;
        const width = (backgroundEnd - backgroundStart) * metrics.width;
        if (!ghosttyColorsEqual(first.background, snapshot.background)) {
          context.fillStyle = cssColor(first.background);
          context.fillRect(left, top, width, height);
        }
        if (first.selected) {
          context.fillStyle = selectionBackground;
          context.fillRect(left, top, width, height);
        }
      }
      backgroundStart = backgroundEnd;
    }

    let runStart = 0;
    while (runStart < row.cells.length) {
      const first = row.cells[runStart];
      if (!first) break;
      if (first.text.length === 0) {
        runStart += 1;
        continue;
      }
      const powerlineShape = POWERLINE_SHAPES.get(first.text);
      if (powerlineShape) {
        if (!first.invisible) {
          drawPowerlineShape(
            context,
            powerlineShape,
            cssColor(first.foreground),
            padding + runStart * metrics.width,
            top,
            metrics.width,
            height,
            1,
          );
        }
        runStart += 1;
        continue;
      }
      let runEnd = runStart + 1;
      let hasBox = boxGlyph(first.text) !== undefined;
      let hasWide = false;
      let text = hasBox ? " " : first.text;
      while (runEnd < row.cells.length) {
        const next = row.cells[runEnd];
        if (!next) break;
        if (next.wide === GHOSTTY_CELL_WIDE.spacerTail) hasWide = true;
        else if (
          next.text.length === 0 ||
          POWERLINE_SHAPES.has(next.text) ||
          !sameTextStyle(next, first)
        ) {
          break;
        }
        if (boxGlyph(next.text)) {
          hasBox = true;
          text += " ";
        } else {
          text += next.text;
        }
        runEnd += 1;
      }
      const left = padding + runStart * metrics.width;
      if (!first.invisible && text.trim().length > 0) {
        if (first.bold !== runBold || first.italic !== runItalic) {
          context.font = fontForCell(first, fontSize, fontFamily);
          runBold = first.bold;
          runItalic = first.italic;
        }
        context.save();
        context.beginPath();
        context.rect(left, top, (runEnd - runStart) * metrics.width, height);
        context.clip();
        context.fillStyle = cssColor(first.foreground);
        if (hasWide) {
          fillGhosttyRunText(
            context,
            row.cells,
            runStart,
            runEnd,
            left,
            top + metrics.baseline,
            metrics.width,
          );
        } else {
          context.fillText(text, left, top + metrics.baseline, (runEnd - runStart) * metrics.width);
        }
        context.restore();
      }
      let boxStyled = false;
      for (let index = runStart; hasBox && !first.invisible && index < runEnd; index += 1) {
        const glyph = row.cells[index]?.text ?? "";
        const box = boxGlyph(glyph);
        if (!box) continue;
        const start = index;
        // Repeated horizontal lines are drawn as one line.
        if (glyph === "\u2500" || glyph === "\u2501")
          while (index + 1 < runEnd && row.cells[index + 1]?.text === glyph) index += 1;
        if (!boxStyled) context.fillStyle = cssColor(first.foreground);
        boxStyled = true;
        const boxLeft = padding + start * metrics.width;
        const width = (index + 1 - start) * metrics.width;
        drawBoxGlyph(context, box, boxLeft, top, width, height, metrics.height, transform);
      }
      runStart = runEnd;
    }

    for (let column = 0; column < row.cells.length; column += 1) {
      const cell = row.cells[column];
      if (!cell || cell.invisible) continue;
      const hoveredLink = inHoveredLink(rowIndex, column);
      if (!cell.underline && !cell.strikethrough && !cell.overline && !hoveredLink) continue;
      const left = padding + column * metrics.width;
      const underline = cell.underline || hoveredLink;
      if (underline && cell.underlineColor) {
        context.fillStyle = cssColor(cell.underlineColor);
        fillCellDecorations(context, NO_LINES, true, left, top, metrics.width, metrics);
      }
      context.fillStyle = cssColor(cell.foreground);
      fillCellDecorations(
        context,
        cell,
        underline && !cell.underlineColor,
        left,
        top,
        metrics.width,
        metrics,
      );
    }
  }

  if (runBold !== undefined) context.font = incomingFont;

  if (cursorOn && snapshot.cursorVisible && snapshot.cursorX >= 0 && snapshot.cursorY >= 0) {
    const left = padding + snapshot.cursorX * metrics.width;
    const top = rowTop(snapshot.cursorY);
    const height = rowTop(snapshot.cursorY + 1) - top;
    const cells = snapshot.rowData[snapshot.cursorY]?.cells ?? [];
    const wide = isWideGlyph(cells, snapshot.cursorX);
    const width = wide ? metrics.width * 2 : metrics.width;
    context.fillStyle = cssColor(snapshot.cursor);
    if (!focused || snapshot.cursorStyle === 3) {
      context.strokeStyle = cssColor(snapshot.cursor);
      context.strokeRect(left + 0.5, top + 0.5, width - 1, height - 1);
    } else if (snapshot.cursorStyle === 0) {
      context.fillRect(left, top, 2, height);
    } else if (snapshot.cursorStyle === 2) {
      context.fillRect(left, top + height - 2, width, 2);
    } else {
      const cell = cells[snapshot.cursorX];
      context.fillRect(left, top, width, height);
      context.fillStyle = cssColor(snapshot.background);
      if (cell?.text && !cell.invisible) {
        const powerlineShape = POWERLINE_SHAPES.get(cell.text);
        const box = BOX_GLYPHS.get(cell.text);
        if (box) {
          drawBoxGlyph(context, box, left, top, metrics.width, height, metrics.height, transform);
        } else if (powerlineShape) {
          drawPowerlineShape(
            context,
            powerlineShape,
            cssColor(snapshot.background),
            left,
            top,
            metrics.width,
            height,
            0,
          );
        } else {
          context.font = fontForCell(cell, fontSize, fontFamily);
          context.textAlign = wide ? "center" : "start";
          context.save();
          context.beginPath();
          context.rect(left, top, width, height);
          context.clip();
          context.fillText(
            cell.text,
            wide ? left + metrics.width : left,
            top + metrics.baseline,
            width,
          );
          context.restore();
          context.textAlign = "start";
        }
      }
      if (cell && !cell.invisible) {
        const underline = cell.underline || inHoveredLink(snapshot.cursorY, snapshot.cursorX);
        fillCellDecorations(context, cell, underline, left, top, width, metrics);
      }
    }
  }
}
