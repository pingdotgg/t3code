/**
 * A design canvas is a folder of self-contained HTML files at the root of a
 * working folder, one frame per file. `canvas.json` is optional and only holds
 * what the HTML can't: a frame's name, size and place on the board.
 */
export const CANVAS_FOLDER = "design.canvas";
export const CANVAS_INDEX_FILE = "canvas.json";

export const DEFAULT_CANVAS_FRAME_WIDTH = 1440;
export const DEFAULT_CANVAS_FRAME_HEIGHT = 900;
const MIN_FRAME_SIZE = 16;
export const MAX_CANVAS_FRAME_WIDTH = 4096;
const MAX_CANVAS_FRAME_HEIGHT = 8192;
const MAX_FRAME_OFFSET = 1_000_000;
const FRAME_GAP = 120;

/** Frames past this count are left off the board; the index reports how many. */
export const MAX_CANVAS_FRAMES = 200;

export interface CanvasFramePlacement {
  readonly name?: string;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

export interface CanvasIndex {
  readonly frames: Readonly<Record<string, CanvasFramePlacement>>;
  /** Set when `canvas.json` exists but can't be used; frames then take defaults. */
  readonly error?: string;
}

export interface CanvasFrame {
  /** The file name without `.html`. */
  readonly id: string;
  /** The file name inside the canvas folder. */
  readonly file: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function isCanvasFrameFile(fileName: string): boolean {
  return /^[^/\\]+\.html$/i.test(fileName) && !fileName.startsWith(".");
}

function canvasFrameId(fileName: string): string {
  return fileName.replace(/\.html$/i, "");
}

const finite = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : undefined;

function parsePlacement(value: unknown): CanvasFramePlacement {
  if (typeof value !== "object" || value === null) return {};
  const entry = value as Record<string, unknown>;
  const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 120) : "";
  const x = finite(entry.x, -MAX_FRAME_OFFSET, MAX_FRAME_OFFSET);
  const y = finite(entry.y, -MAX_FRAME_OFFSET, MAX_FRAME_OFFSET);
  const width = finite(entry.width, MIN_FRAME_SIZE, MAX_CANVAS_FRAME_WIDTH);
  const height = finite(entry.height, MIN_FRAME_SIZE, MAX_CANVAS_FRAME_HEIGHT);
  return {
    ...(name ? { name } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** Reads `canvas.json`. A missing file is an empty index; a broken one keeps the board usable. */
export function parseCanvasIndex(text: string | null | undefined): CanvasIndex {
  if (text === null || text === undefined || text.trim() === "") return { frames: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { frames: {}, error: `${CANVAS_INDEX_FILE} is not valid JSON.` };
  }
  const frames = (parsed as { frames?: unknown } | null)?.frames;
  if (typeof frames !== "object" || frames === null || Array.isArray(frames)) {
    return {
      frames: {},
      error: `${CANVAS_INDEX_FILE} needs a "frames" object keyed by file name.`,
    };
  }
  return {
    frames: Object.fromEntries(
      Object.entries(frames)
        .filter(([file]) => isCanvasFrameFile(file))
        .map(([file, value]) => [file, parsePlacement(value)]),
    ),
  };
}

/**
 * The frames on the board, in file-name order. A frame the index doesn't place
 * goes in a row to the right of the placed ones, so a new HTML file shows up
 * without anyone editing `canvas.json`.
 */
export function layoutCanvasFrames(
  fileNames: ReadonlyArray<string>,
  index: CanvasIndex,
): ReadonlyArray<CanvasFrame> {
  const files = fileNames.filter(isCanvasFrameFile).sort().slice(0, MAX_CANVAS_FRAMES);
  const sized = files.map((file) => {
    const placement = index.frames[file] ?? {};
    return {
      file,
      placement,
      width: placement.width ?? DEFAULT_CANVAS_FRAME_WIDTH,
      height: placement.height ?? DEFAULT_CANVAS_FRAME_HEIGHT,
    };
  });
  const placed = sized.filter(
    ({ placement }) => placement.x !== undefined && placement.y !== undefined,
  );
  let nextX =
    placed.length === 0
      ? 0
      : Math.max(...placed.map(({ placement, width }) => placement.x! + width)) + FRAME_GAP;
  const rowY = placed.length === 0 ? 0 : Math.min(...placed.map(({ placement }) => placement.y!));
  return sized.map(({ file, placement, width, height }) => {
    const id = canvasFrameId(file);
    const base = { id, file, name: placement.name ?? id, width, height };
    if (placement.x !== undefined && placement.y !== undefined) {
      return { ...base, x: placement.x, y: placement.y };
    }
    const x = nextX;
    nextX += width + FRAME_GAP;
    return { ...base, x, y: rowY };
  });
}

/** The box around every frame, or null for an empty board. */
export function canvasBounds(frames: ReadonlyArray<CanvasFrame>): CanvasBounds | null {
  if (frames.length === 0) return null;
  const x = Math.min(...frames.map((frame) => frame.x));
  const y = Math.min(...frames.map((frame) => frame.y));
  return {
    x,
    y,
    width: Math.max(...frames.map((frame) => frame.x + frame.width)) - x,
    height: Math.max(...frames.map((frame) => frame.y + frame.height)) - y,
  };
}
