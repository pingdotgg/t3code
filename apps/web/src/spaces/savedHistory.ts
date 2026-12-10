export interface SpaceSavedHistoryHandle {
  /** Whether the saved change can be undone or redone right now. */
  availability(): { undo: boolean; redo: boolean };
  run(direction: "undo" | "redo"): void;
}
