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
  /** The element that scrolls the text. */
  readonly scroller: HTMLElement;
  setSelection(anchor: number, head: number): void;
  replace(from: number, to: number, text: string): void;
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
  /** Optional operation batching hooks so bulk commands (e.g. `:%s`) commit in one transaction. */
  beginOperation?(): void;
  flush?(): void;
  endOperation?(failed?: boolean): void;
}

export type VimMode = "insert" | "normal" | "visual" | "visual line" | "visual block" | "replace";
