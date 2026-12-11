import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
  type TerminalSpan,
} from "@t3tools/shared/terminalOutput";
import { T, Var } from "gt-react";
import { memo, useLayoutEffect, useRef } from "react";

import { useTheme } from "../../hooks/useTheme";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import type { TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;
const MAX_TOTAL_SPANS = 2_000;
const LINE_SPAN_CACHE_LIMIT = 4_096;
const LINE_HISTORY_CACHE_LIMIT = 4;
const HEAD_TRIM_PROBE_CHARS = 512;
const ESC = "\u001b";
const ESC_CSI = `${ESC}[`;

interface TerminalOutputLine {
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
const lineSpanCaches: Record<"dark" | "light", Map<string, ReadonlyArray<TerminalSpan>>> = {
  dark: new Map(),
  light: new Map(),
};
const plainLineCache = new Map<string, string>();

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

function splitTerminalLines(text: string): ReadonlyArray<TerminalOutputLine> {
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

function evictQuarter<K, V>(cache: Map<K, V>): void {
  let drop = Math.max(1, Math.floor(cache.size / 4));
  for (const staleKey of cache.keys()) {
    cache.delete(staleKey);
    drop -= 1;
    if (drop <= 0) break;
  }
}

function cachedLineSpans(
  lineText: string,
  entryPen: string,
  theme: "dark" | "light",
): ReadonlyArray<TerminalSpan> {
  const cache = lineSpanCaches[theme];
  const key = `${entryPen}\0${lineText}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const input = entryPen === "" ? lineText : `${ESC}[0;${entryPen}m${lineText}`;
  const spans = terminalOutputSpans(input, TERMINAL_PALETTES[theme], MAX_TOTAL_SPANS);
  if (cache.size >= LINE_SPAN_CACHE_LIMIT) evictQuarter(cache);
  cache.set(key, spans);
  return spans;
}

function cachedPlainLine(lineText: string): string {
  if (!lineText.includes(ESC)) return lineText;
  const cached = plainLineCache.get(lineText);
  if (cached !== undefined) return cached;
  const plain = terminalOutputPlainText(lineText);
  if (plainLineCache.size >= LINE_SPAN_CACHE_LIMIT) evictQuarter(plainLineCache);
  plainLineCache.set(lineText, plain);
  return plain;
}

interface ResolvedOutputLine {
  readonly id: number;
  readonly plainText: string | null;
  readonly spans: ReadonlyArray<TerminalSpan> | null;
  readonly newlineAfter: boolean;
}

function resolveOutputLines(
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
        plainText: cachedPlainLine(line.text),
        spans: null,
        newlineAfter: line.newlineAfter,
      });
      continue;
    }

    const fullSpans = cachedLineSpans(line.text, line.entryPen, theme);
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

const CommandOutputLine = memo(function CommandOutputLine(props: {
  readonly plainText: string | null;
  readonly spans: ReadonlyArray<TerminalSpan> | null;
  readonly newlineAfter: boolean;
}) {
  if (props.spans === null) {
    const text = props.plainText ?? "";
    if (text.length === 0) return props.newlineAfter ? "\n" : null;
    return props.newlineAfter ? `${text}\n` : text;
  }
  if (props.spans.length === 0) return props.newlineAfter ? "\n" : null;
  if (props.spans.length === 1 && props.spans[0]!.style === null) {
    return props.newlineAfter ? `${props.spans[0]!.text}\n` : props.spans[0]!.text;
  }
  return (
    <>
      {props.spans.map((span, index) =>
        span.style === null ? (
          span.text
        ) : (
          // Spans within a cached immutable line never reorder.
          // oxlint-disable-next-line react/no-array-index-key
          <span key={index} style={span.style}>
            {span.text}
          </span>
        ),
      )}
      {props.newlineAfter ? "\n" : null}
    </>
  );
});

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const text = data?.output.text ?? "";
  const { resolvedTheme } = useTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  if (text.length === 0) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (data === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return data.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  // Parse after all hooks to preserve the text/theme compiler cache.
  const lines = resolveOutputLines(splitTerminalLines(text), resolvedTheme);
  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        const element = event.currentTarget;
        followRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
      }}
      className="max-h-80 overflow-auto text-muted-foreground"
    >
      {data?.output.truncated ? (
        <div className="italic">
          <T>Earlier output not shown</T>
        </div>
      ) : null}
      {lines.map((line) => (
        <CommandOutputLine
          key={line.id}
          plainText={line.plainText}
          spans={line.spans}
          newlineAfter={line.newlineAfter}
        />
      ))}
    </div>
  );
}
