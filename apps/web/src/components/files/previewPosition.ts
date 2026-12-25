import { createContext } from "react";

/** Names the open workspace file per environment and thread, so viewers outlive remounts. */
export const PreviewPositionKey = createContext<string | null>(null);

export function previewPositionKey(
  ...parts: readonly [environmentId: string, threadId: string, cwd: string, path: string]
): string {
  return JSON.stringify(parts);
}

/** Reading positions outlive the preview, which unmounts when the file or thread changes. */
export function createPositionMemory<T>(limit = 100) {
  const positions = new Map<string, T>();
  return {
    get: (key: string | null) => (key === null ? undefined : positions.get(key)),
    set(key: string | null, position: T) {
      if (key === null) return;
      positions.delete(key);
      positions.set(key, position);
      const oldest = positions.keys().next();
      if (positions.size > limit && !oldest.done) positions.delete(oldest.value);
    },
  };
}

export type SourcePreviewPosition =
  | { readonly kind: "offset"; readonly scrollTop: number }
  | { readonly kind: "line"; readonly line: number };

export type RenderedMarkdownPosition =
  | { readonly kind: "chunk"; readonly index: number; readonly viewOffset: number }
  | { readonly kind: "footnotes"; readonly viewOffset: number }
  | { readonly kind: "line"; readonly line: number };

export const sourcePreviewPositions = createPositionMemory<SourcePreviewPosition>();
export const renderedMarkdownPositions = createPositionMemory<RenderedMarkdownPosition>();

export interface MarkdownChunkLineRange {
  readonly index: number;
  readonly startLine: number;
  readonly lines: number;
}

export interface RenderedLineTarget {
  readonly index: number;
  readonly fraction: number;
}

/** Maps a 1-based source line to its Markdown chunk and fractional offset within that chunk. */
export function resolveRenderedLineTarget(
  chunks: readonly MarkdownChunkLineRange[],
  line: number,
): RenderedLineTarget | undefined {
  const last = chunks.at(-1);
  if (!last) return undefined;
  if (line <= 1) return { index: 0, fraction: 0 };

  const totalLines = Math.max(1, last.startLine + last.lines - 1);
  const clampedLine = Math.min(Math.max(1, line), totalLines);
  const target =
    chunks.find((chunk) => clampedLine < chunk.startLine + Math.max(1, chunk.lines)) ?? last;
  const lineSpan = Math.max(1, target.lines);
  const fraction = Math.min(1, Math.max(0, (clampedLine - target.startLine) / lineSpan));
  return { index: target.index, fraction };
}

/** Estimates the 1-based source line at the top of a scrolled chunked Markdown viewport. */
export function resolveRenderedTopLine(input: {
  readonly chunks: readonly MarkdownChunkLineRange[];
  readonly itemIndex: number;
  readonly scroll: number;
  readonly itemTop: number;
  readonly itemSize: number | undefined;
  readonly estimatedLinePx: number;
  readonly footnotesLine?: number | undefined;
}): number | null {
  const last = input.chunks.at(-1);
  if (!last) return null;
  if (input.scroll <= 0) return 1;

  const totalLines = Math.max(1, last.startLine + last.lines - 1);
  const chunk = input.chunks[input.itemIndex];
  if (!chunk) {
    return input.footnotesLine !== undefined
      ? Math.min(Math.max(1, input.footnotesLine), totalLines)
      : totalLines;
  }

  const lineSpan = Math.max(1, chunk.lines);
  const effectiveSize =
    input.itemSize !== undefined && input.itemSize > 0
      ? input.itemSize
      : lineSpan * input.estimatedLinePx;
  const scrolledIntoChunk = Math.max(0, input.scroll - input.itemTop);
  const fraction = effectiveSize > 0 ? Math.min(1, scrolledIntoChunk / effectiveSize) : 0;
  const line = Math.floor(chunk.startLine + fraction * lineSpan);
  return Math.min(Math.max(1, line), totalLines);
}
