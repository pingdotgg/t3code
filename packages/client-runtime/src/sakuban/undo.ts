export const MAX_SPEC_UNDO_ENTRIES = 100;

export interface SpecUndoEntry {
  readonly path: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly selectedRefBefore: string | null;
  readonly selectedRefAfter: string | null;
  readonly label: string;
}

export interface SpecUndoStack {
  readonly past: ReadonlyArray<SpecUndoEntry>;
  readonly future: ReadonlyArray<SpecUndoEntry>;
}

export const EMPTY_UNDO_STACK: SpecUndoStack = {
  past: [],
  future: [],
};

export function pushSpecUndo(stack: SpecUndoStack, entry: SpecUndoEntry): SpecUndoStack {
  const nextPast =
    stack.past.length >= MAX_SPEC_UNDO_ENTRIES
      ? [...stack.past.slice(stack.past.length - MAX_SPEC_UNDO_ENTRIES + 1), entry]
      : [...stack.past, entry];
  return {
    past: nextPast,
    future: [],
  };
}

export function peekSpecUndo(stack: SpecUndoStack): SpecUndoEntry | undefined {
  return stack.past[stack.past.length - 1];
}

export function peekSpecRedo(stack: SpecUndoStack): SpecUndoEntry | undefined {
  return stack.future[stack.future.length - 1];
}

export function commitSpecUndo(stack: SpecUndoStack): SpecUndoStack {
  const entry = peekSpecUndo(stack);
  if (!entry) return stack;
  return {
    past: stack.past.slice(0, -1),
    future: [...stack.future, entry],
  };
}

export function commitSpecRedo(stack: SpecUndoStack): SpecUndoStack {
  const entry = peekSpecRedo(stack);
  if (!entry) return stack;
  return {
    past: [...stack.past, entry],
    future: stack.future.slice(0, -1),
  };
}

export function canApplyUndoEntry(entry: SpecUndoEntry, currentFileHash: string | null): boolean {
  return currentFileHash !== null && currentFileHash === entry.afterHash;
}

export function canApplyRedoEntry(entry: SpecUndoEntry, currentFileHash: string | null): boolean {
  return currentFileHash !== null && currentFileHash === entry.beforeHash;
}
