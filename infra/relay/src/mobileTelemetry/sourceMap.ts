// A production Hermes map has over a million segments. General-purpose decoders hold
// each as its own array, past a Worker isolate's memory budget; typed arrays fit.

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = new Int8Array(128).fill(-1);
for (let index = 0; index < BASE64.length; index += 1) {
  BASE64_VALUES[BASE64.charCodeAt(index)] = index;
}
const COMMA = 44;
const SEMICOLON = 59;
/** The relay caches two decoded maps in a 128 MB isolate. */
const MAX_DECODED_BYTES = 32 * 1024 * 1024;

export interface CompactSourceMap {
  readonly sources: ReadonlyArray<string>;
  /** Segment index where each generated line starts, plus one past the last line. */
  readonly lineStarts: Int32Array;
  readonly generatedColumns: Int32Array;
  /** -1 for segments that map to no source. */
  readonly sourceIndexes: Int32Array;
  readonly originalLines: Int32Array;
  readonly originalColumns: Int32Array;
}

interface OriginalPosition {
  readonly source: string;
  /** 1-based. */
  readonly line: number;
  /** 0-based, as source maps store it. */
  readonly column: number;
}

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

type SegmentColumns = Omit<CompactSourceMap, "sources">;

/**
 * Decodes `mappings` and returns how many segments it keeps, or -1 if a segment is malformed.
 * With `into`, also writes them there. One inlined loop: a Hermes map has millions of segments,
 * and a per-segment callback with float VLQ math doubled the decode time.
 */
function decodeSegments(mappings: string, into: SegmentColumns | undefined): number {
  let line = 0;
  let generatedColumn = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let kept = 0;
  let lastLine = -1;
  let lastSource = -2;
  let lastOriginalLine = 0;
  let lastOriginalColumn = 0;
  let startedLine = 0;
  let index = 0;

  while (index < mappings.length) {
    const code = mappings.charCodeAt(index);
    if (code === SEMICOLON) {
      line += 1;
      generatedColumn = 0;
      index += 1;
      continue;
    }
    if (code === COMMA) {
      index += 1;
      continue;
    }

    // Names keep the running offsets right but are not stored: they name an identifier, not the function.
    let field0 = 0;
    let field1 = 0;
    let field2 = 0;
    let field3 = 0;
    let fieldCount = 0;
    while (index < mappings.length) {
      const next = mappings.charCodeAt(index);
      if (next === COMMA || next === SEMICOLON) break;
      let value = 0;
      let shift = 0;
      let digit: number;
      do {
        const char = mappings.charCodeAt(index);
        digit = char < 128 ? BASE64_VALUES[char]! : -1;
        if (digit === -1) return -1;
        // Integer shifts until one could reach the sign bit, then exact float math.
        value += shift < 30 ? (digit & 31) << shift : (digit & 31) * 2 ** shift;
        shift += 5;
        index += 1;
      } while (digit & 32);
      const negative = value % 2;
      value = (value - negative) / 2;
      if (negative) value = -value;
      if (fieldCount === 0) field0 = value;
      else if (fieldCount === 1) field1 = value;
      else if (fieldCount === 2) field2 = value;
      else if (fieldCount === 3) field3 = value;
      fieldCount += 1;
    }
    if (fieldCount !== 1 && fieldCount !== 4 && fieldCount !== 5) return -1;

    generatedColumn += field0;
    let source = -1;
    let segmentLine = 0;
    let segmentColumn = 0;
    if (fieldCount !== 1) {
      sourceIndex += field1;
      originalLine += field2;
      originalColumn += field3;
      source = sourceIndex;
      segmentLine = originalLine;
      segmentColumn = originalColumn;
    }
    // Hermes maps most bytecode instructions to the same position as the one before; a lookup
    // lands on the earlier segment instead with the same answer. Dropping them shrinks our iOS
    // map from 2.1M segments to 1.2M.
    const repeats =
      line === lastLine &&
      source === lastSource &&
      (source === -1 || (segmentLine === lastOriginalLine && segmentColumn === lastOriginalColumn));
    lastLine = line;
    lastSource = source;
    lastOriginalLine = segmentLine;
    lastOriginalColumn = segmentColumn;
    if (repeats) continue;

    if (into) {
      while (startedLine < line) {
        startedLine += 1;
        into.lineStarts[startedLine] = kept;
      }
      into.generatedColumns[kept] = generatedColumn;
      into.sourceIndexes[kept] = source;
      into.originalLines[kept] = segmentLine;
      into.originalColumns[kept] = segmentColumn;
    }
    kept += 1;
  }
  if (into) {
    while (startedLine < into.lineStarts.length - 1) {
      startedLine += 1;
      into.lineStarts[startedLine] = kept;
    }
  }
  return kept;
}

/**
 * `too_large` past the decode budget; `invalid` for anything but a version 3 map, including
 * index maps, which React Native never emits.
 */
export function decodeSourceMap(raw: unknown): CompactSourceMap | "too_large" | "invalid" {
  if (typeof raw !== "object" || raw === null) return "invalid";
  const version = Reflect.get(raw, "version");
  const mappings = Reflect.get(raw, "mappings");
  const sources = Reflect.get(raw, "sources");
  const sourceRoot = Reflect.get(raw, "sourceRoot");
  if (version !== 3 || typeof mappings !== "string" || !isStringArray(sources)) return "invalid";

  // The first pass counts what the second keeps, so the arrays are allocated at their exact size.
  let lineCount = 1;
  for (let index = 0; index < mappings.length; index += 1) {
    if (mappings.charCodeAt(index) === SEMICOLON) lineCount += 1;
  }
  const kept = decodeSegments(mappings, undefined);
  if (kept === -1) return "invalid";

  const prefixLength = typeof sourceRoot === "string" ? sourceRoot.length + 1 : 0;
  let sourceChars = 0;
  for (const source of sources) sourceChars += source.length + prefixLength;
  // A path takes up to two bytes a character, plus its string header and array slot.
  const decodedBytes = kept * 16 + (lineCount + 1) * 4 + sourceChars * 2 + sources.length * 32;
  if (decodedBytes > MAX_DECODED_BYTES) return "too_large";

  const columns: SegmentColumns = {
    lineStarts: new Int32Array(lineCount + 1),
    generatedColumns: new Int32Array(kept),
    sourceIndexes: new Int32Array(kept),
    originalLines: new Int32Array(kept),
    originalColumns: new Int32Array(kept),
  };
  decodeSegments(mappings, columns);

  const prefix = typeof sourceRoot === "string" && sourceRoot !== "" ? sourceRoot : undefined;
  return {
    sources: prefix ? sources.map((source) => `${prefix.replace(/\/?$/u, "/")}${source}`) : sources,
    ...columns,
  };
}

/** `line` is 1-based and `column` 0-based, as in `@jridgewell/trace-mapping`. */
function originalPositionFor(
  map: CompactSourceMap,
  line: number,
  column: number,
): OriginalPosition | undefined {
  const lineIndex = line - 1;
  if (lineIndex < 0 || lineIndex >= map.lineStarts.length - 1) return undefined;
  const lineStart = map.lineStarts[lineIndex]!;
  // An exact hit takes the first segment at `column`: Hermes maps a function's first
  // instruction twice (declaration, then first statement), and other libraries take the first.
  let low = lineStart;
  let high = map.lineStarts[lineIndex + 1]!;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (map.generatedColumns[middle]! < column) low = middle + 1;
    else high = middle;
  }
  const exact = low < map.lineStarts[lineIndex + 1]! && map.generatedColumns[low] === column;
  const found = exact ? low : low - 1;
  if (found < lineStart) return undefined;
  const sourceIndex = map.sourceIndexes[found]!;
  const source = sourceIndex === -1 ? undefined : map.sources[sourceIndex];
  if (source === undefined) return undefined;
  return {
    source,
    line: map.originalLines[found]! + 1,
    column: map.originalColumns[found]!,
  };
}

/**
 * `at render (address at index.android.bundle:1:48213)`: Hermes prints the bytecode offset,
 * the composed map's generated column. On iOS the path is absolute, and an OTA bundle's
 * contains a space (`Application Support`).
 */
const FRAME_MARKER = "address at ";
const FRAME_POSITION = /:(\d+):(\d+)\)?$/u;

/**
 * One anchored match and a few scans instead of `/address at (.+?):(\d+):(\d+)(?=\)?$)/`, which
 * retries from every marker and is quadratic on a line of them. Telemetry is unauthenticated.
 */
function bundleFrame(line: string) {
  const position = FRAME_POSITION.exec(line);
  if (!position) return null;
  // `.` stops at these, so a path never spans one.
  const lineBreak = Math.max(
    line.lastIndexOf("\r", position.index),
    line.lastIndexOf("\u2028", position.index),
    line.lastIndexOf("\u2029", position.index),
  );
  const index = line.indexOf(FRAME_MARKER, lineBreak + 1);
  const pathStart = index + FRAME_MARKER.length;
  if (index === -1 || pathStart >= position.index) return null;
  return {
    index,
    path: line.slice(pathStart, position.index),
    line: Number(position[1]),
    column: Number(position[2]),
    /** After the column, before a closing parenthesis. */
    end: line.length - (line.endsWith(")") ? 1 : 0),
  };
}
/** Hermes's own runtime, not in the map. */
const HERMES_RUNTIME = "InternalBytecode.js";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** iOS bundle paths carry per-install container UUIDs, which split one crash into many groups. */
export function stripBundlePaths(stack: string): string {
  return stack
    .split("\n")
    .map((line) => {
      const frame = bundleFrame(line);
      if (!frame || !frame.path.includes("/")) return line;
      const start = frame.index + FRAME_MARKER.length;
      return line.slice(0, start) + baseName(frame.path) + line.slice(start + frame.path.length);
    })
    .join("\n");
}

interface SymbolicatedStack {
  readonly stack: string;
  /** Frames in the app bundle. */
  readonly bundleFrames: number;
  /** Bundle frames the map resolved. */
  readonly mappedFrames: number;
  /** How much longer the stack got. */
  readonly growth: number;
}

/** Once the stack would grow by more than `maxGrowth`, the remaining frames keep their offsets. */
export function symbolicateStack(
  stack: string,
  map: CompactSourceMap,
  maxGrowth: number,
): SymbolicatedStack {
  let bundleFrames = 0;
  let mappedFrames = 0;
  let growth = 0;
  let exhausted = false;
  const lines = stack.split("\n").map((line) => {
    const frame = bundleFrame(line);
    if (!frame || baseName(frame.path) === HERMES_RUNTIME) return line;
    bundleFrames += 1;
    if (exhausted) return line;
    const position = originalPositionFor(map, frame.line, frame.column);
    if (!position) return line;
    const lineAndColumn = `:${position.line}:${position.column + 1}`;
    const added = position.source.length + lineAndColumn.length - (frame.end - frame.index);
    if (growth + added > maxGrowth) {
      exhausted = true;
      return line;
    }
    growth += added;
    mappedFrames += 1;
    // Spliced, not `replace`d: a replacement string would expand `$&` and `$'` in the path.
    return line.slice(0, frame.index) + position.source + lineAndColumn + line.slice(frame.end);
  });
  return { stack: lines.join("\n"), bundleFrames, mappedFrames, growth };
}
