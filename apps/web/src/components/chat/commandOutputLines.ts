import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
  type TerminalSpan,
} from "@t3tools/shared/terminalOutput";

const MAX_TOTAL_SPANS = 2_000;
const LINE_CACHE_MAX_CHARS = 1_000_000;
const LINE_HISTORY_CACHE_LIMIT = 4;
const HEAD_TRIM_PROBE_CHARS = 512;
const ESC = "\u001b";
const ESC_CSI = `${ESC}[`;

export interface TerminalOutputLine {
  readonly id: number;
  readonly offset: number;
  readonly text: string;
  readonly entryPen: string;
  readonly newlineAfter: boolean;
}

interface CachedLines {
  readonly text: string;
  readonly lines: ReadonlyArray<TerminalOutputLine>;
  readonly lastLineStart: number;
  readonly lastLineIndex: number;
  readonly lastLineEntryPen: string;
}

let nextLineId = 1;
const recentLineCaches: CachedLines[] = [];
// Only completed lines are cached: the streaming last line changes on every update, and caching
// each version of a long one would retain hundreds of megabytes after the panel is gone.
interface LineCache<V> {
  readonly entries: Map<string, V>;
  chars: number;
}
const lineSpanCaches: Record<"dark" | "light", LineCache<ReadonlyArray<TerminalSpan>>> = {
  dark: { entries: new Map(), chars: 0 },
  light: { entries: new Map(), chars: 0 },
};
const plainLineCache: LineCache<string> = { entries: new Map(), chars: 0 };

function advancePen(text: string, entryPen: string): string {
  if (!text.includes(ESC_CSI)) return entryPen;
  let pen = entryPen;
  let cursor = 0;
  while (cursor < text.length) {
    const escape = text.indexOf(ESC_CSI, cursor);
    if (escape === -1) break;
    const end = text.indexOf("m", escape + 2);
    if (end === -1) break;
    const params = text.slice(escape + 2, end);
    pen = params === "" || params === "0" ? "" : params.replace(/^0;/u, "");
    cursor = end + 1;
  }
  return pen;
}

function appendParsedLines(
  lines: TerminalOutputLine[],
  text: string,
  fromOffset: number,
  initialPen: string,
): {
  readonly lastLineStart: number;
  readonly lastLineIndex: number;
  readonly lastLineEntryPen: string;
} {
  let pen = initialPen;
  let lineStart = fromOffset;
  let lastLineStart = fromOffset;
  let lastLineIndex = lines.length;
  let lastLineEntryPen = pen;

  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const hasNewline = newline !== -1;

    lastLineStart = lineStart;
    lastLineIndex = lines.length;
    lastLineEntryPen = pen;

    const lineText = text.slice(lineStart, lineEnd);
    lines.push({
      id: nextLineId++,
      offset: lineStart,
      text: lineText,
      entryPen: pen,
      newlineAfter: hasNewline,
    });
    pen = advancePen(lineText, pen);

    if (!hasNewline) break;
    lineStart = newline + 1;
    if (lineStart === text.length) {
      lastLineStart = lineStart;
      lastLineIndex = lines.length;
      lastLineEntryPen = pen;
      break;
    }
  }

  return { lastLineStart, lastLineIndex, lastLineEntryPen };
}

function findLineIndexByOffset(
  lines: ReadonlyArray<TerminalOutputLine>,
  targetOffset: number,
): number {
  let low = 0;
  let high = lines.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const offset = lines[mid]!.offset;
    if (offset === targetOffset) return mid;
    if (offset < targetOffset) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

function rememberLineCache(entry: CachedLines): void {
  recentLineCaches.push(entry);
  if (recentLineCaches.length > LINE_HISTORY_CACHE_LIMIT) {
    recentLineCaches.shift();
  }
}

export function splitTerminalLines(text: string): ReadonlyArray<TerminalOutputLine> {
  for (let index = recentLineCaches.length - 1; index >= 0; index -= 1) {
    const cached = recentLineCaches[index]!;
    if (cached.text === text) return cached.lines;
  }

  // Streaming append: reuse all complete preceding lines and their stable IDs.
  for (let index = recentLineCaches.length - 1; index >= 0; index -= 1) {
    const cached = recentLineCaches[index]!;
    if (text.length > cached.text.length && text.startsWith(cached.text)) {
      const lines = cached.lines.slice(0, cached.lastLineIndex);
      const tail = appendParsedLines(lines, text, cached.lastLineStart, cached.lastLineEntryPen);
      recentLineCaches[index] = { text, lines, ...tail };
      return lines;
    }
  }

  // 64 KiB head-trim during streaming: preserve IDs of surviving lines so React doesn't rewrite them.
  const probe = text.slice(0, Math.min(text.length, HEAD_TRIM_PROBE_CHARS));
  if (probe.length > 0) {
    for (let index = recentLineCaches.length - 1; index >= 0; index -= 1) {
      const cached = recentLineCaches[index]!;
      const matchOffset = cached.text.indexOf(probe);
      if (matchOffset <= 0 || cached.text[matchOffset - 1] !== "\n") continue;
      const overlapLen = cached.lastLineStart - matchOffset;
      if (overlapLen <= 0 || !text.startsWith(cached.text.slice(matchOffset, cached.lastLineStart)))
        continue;
      const droppedIndex = findLineIndexByOffset(cached.lines, matchOffset);
      if (droppedIndex === -1) continue;
      const surviving = cached.lines.slice(droppedIndex, cached.lastLineIndex);
      if (surviving.length === 0 || surviving[0]!.entryPen !== "") continue;
      const lines: TerminalOutputLine[] = surviving.map((line) => ({
        ...line,
        offset: line.offset - matchOffset,
      }));
      const tail = appendParsedLines(lines, text, overlapLen, cached.lastLineEntryPen);
      recentLineCaches[index] = { text, lines, ...tail };
      return lines;
    }
  }

  const lines: TerminalOutputLine[] = [];
  const tail = appendParsedLines(lines, text, 0, "");
  rememberLineCache({ text, lines, ...tail });
  return lines;
}

function cacheLine<V>(cache: LineCache<V>, key: string, value: V): void {
  if (key.length > LINE_CACHE_MAX_CHARS) return;
  for (const staleKey of cache.entries.keys()) {
    if (cache.chars + key.length <= LINE_CACHE_MAX_CHARS) break;
    cache.entries.delete(staleKey);
    cache.chars -= staleKey.length;
  }
  cache.entries.set(key, value);
  cache.chars += key.length;
}

function cachedLineSpans(
  line: TerminalOutputLine,
  theme: "dark" | "light",
): ReadonlyArray<TerminalSpan> {
  const cache = lineSpanCaches[theme];
  const key = `${line.entryPen}\0${line.text}`;
  const cached = cache.entries.get(key);
  if (cached !== undefined) return cached;

  const input = line.entryPen === "" ? line.text : `${ESC}[0;${line.entryPen}m${line.text}`;
  const spans = terminalOutputSpans(input, TERMINAL_PALETTES[theme], MAX_TOTAL_SPANS);
  if (line.newlineAfter) cacheLine(cache, key, spans);
  return spans;
}

function cachedPlainLine(line: TerminalOutputLine): string {
  if (!line.text.includes(ESC)) return line.text;
  const cached = plainLineCache.entries.get(line.text);
  if (cached !== undefined) return cached;
  const plain = terminalOutputPlainText(line.text);
  if (line.newlineAfter) cacheLine(plainLineCache, line.text, plain);
  return plain;
}

export interface ResolvedOutputLine {
  readonly id: number;
  readonly plainText: string | null;
  readonly spans: ReadonlyArray<TerminalSpan> | null;
  readonly newlineAfter: boolean;
}

export function resolveOutputLines(
  lines: ReadonlyArray<TerminalOutputLine>,
  theme: "dark" | "light",
): ReadonlyArray<ResolvedOutputLine> {
  let remainingSpans = MAX_TOTAL_SPANS;
  const palette = TERMINAL_PALETTES[theme];
  const resolved: ResolvedOutputLine[] = [];

  for (const line of lines) {
    if (line.entryPen === "" && !line.text.includes(ESC_CSI)) {
      resolved.push({
        id: line.id,
        plainText: line.text,
        spans: null,
        newlineAfter: line.newlineAfter,
      });
      continue;
    }

    if (remainingSpans <= 0) {
      resolved.push({
        id: line.id,
        plainText: cachedPlainLine(line),
        spans: null,
        newlineAfter: line.newlineAfter,
      });
      continue;
    }

    const fullSpans = cachedLineSpans(line, theme);
    if (fullSpans.length <= remainingSpans) {
      remainingSpans -= fullSpans.length;
      resolved.push({
        id: line.id,
        plainText: null,
        spans: fullSpans,
        newlineAfter: line.newlineAfter,
      });
      continue;
    }

    const input = line.entryPen === "" ? line.text : `${ESC}[0;${line.entryPen}m${line.text}`;
    const cappedSpans = terminalOutputSpans(input, palette, remainingSpans);
    remainingSpans = 0;
    resolved.push({
      id: line.id,
      plainText: null,
      spans: cappedSpans,
      newlineAfter: line.newlineAfter,
    });
  }

  return resolved;
}

export function cachedLineChars(): number {
  return lineSpanCaches.dark.chars + lineSpanCaches.light.chars + plainLineCache.chars;
}
