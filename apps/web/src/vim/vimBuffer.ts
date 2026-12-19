import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

export interface VimReplacement {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export function vimSearchPattern(query: RegExp) {
  const flags = query.global ? query.flags : `${query.flags}g`;
  try {
    return new RegExp(query.source, query.unicode || flags.includes("v") ? flags : `${flags}u`);
  } catch {
    // The core also constructs legacy expressions with identity escapes, such as \#.
    return new RegExp(query.source, query.hasIndices ? flags : `${flags}d`);
  }
}

// An insertion moves past a split character, a range widens over it.
export function snapVimRange(text: string, from: number, to: number) {
  const start = splitsSurrogatePair(text, from) ? (from === to ? from + 1 : from - 1) : from;
  const end = splitsSurrogatePair(text, to) ? to + 1 : to;
  return [start, end] as const;
}

// Snap legacy matches before the core expands & and captures, so edits and cursor math agree.
export function normalizeVimMatch(match: RegExpExecArray): void {
  if (!match.indices) return;
  const text = match.input;
  for (const [index, range] of match.indices.entries()) {
    if (!range) continue;
    const [start, end] = snapVimRange(text, range[0], range[1]);
    if (index === 0) match.index = start;
    match[index] = text.slice(start, end);
  }
}

/**
 * The text a vim host edits, as plain lines joined by "\n". Offsets count UTF-16 code units of
 * that text. The owner maps them to its own document and reports changes back to the host.
 */
export interface VimBuffer {
  readonly text: string;
  /** Offsets where each line starts; the first is always 0. */
  readonly lineStarts: ReadonlyArray<number>;
  readonly selection: { readonly anchor: number; readonly head: number };
  readonly editable: boolean;
  /** The element that receives keys and focus. */
  readonly input: HTMLElement;
  setSelection(anchor: number, head: number): void;
  replace(from: number, to: number, text: string, linewise?: boolean): void;
  replaceRanges(edits: readonly VimReplacement[]): void;
  /** Breaks the line at the cursor the way Enter would, keeping list and code structure. */
  newline(): void;
  indent(fromLine: number, toLine: number, more: boolean): void;
  undo(): void;
  redo(): void;
  /** Viewport coordinates of the character box at an offset. */
  coordsAt(offset: number): { left: number; top: number; bottom: number } | null;
  offsetAt(left: number, top: number): number | null;
  lineHeight(): number;
  setSearchHighlight(query: RegExp | null): void;
  /** Shows the engine's prompt or message, or clears it with null. */
  showPanel(panel: HTMLElement | null): void;
  /** Commit a bulk command such as `:%s` in one transaction, or discard it on failure. */
  flush(failed?: boolean): void;
}

export type VimMode = "insert" | "normal" | "visual" | "visual line" | "visual block" | "replace";
