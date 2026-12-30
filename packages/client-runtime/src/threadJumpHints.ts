import { deadlineAfter, deadlineStore, type ClockStore } from "./clock.ts";

/** Matches the desktop sidebar, so a quick ⌘N never flashes the hints. */
const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;

const THREAD_JUMP_SLOTS = 9;

/** Whether the thread jump hints show: the jump modifier alone held past the delay. */
export interface ThreadJumpHints extends ClockStore<boolean> {
  /** Native key capture reports the jump modifier pressed on its own, or let go. */
  readonly setModifierHeld: (held: boolean) => void;
  /**
   * The row keys the jump shortcuts open, in order. While the hints show, this is the order at
   * their first read, so incoming activity cannot move a number off the row it labels.
   */
  readonly order: (liveKeys: ReadonlyArray<string>) => ReadonlyArray<string>;
}

export function createThreadJumpHints(delayMs = THREAD_JUMP_HINT_SHOW_DELAY_MS): ThreadJumpHints {
  const listeners = new Set<() => void>();
  let held = false;
  let visible = false;
  let frozen: ReadonlyArray<string> | null = null;
  let stopDeadline = () => {};

  const setVisible = (next: boolean) => {
    if (visible === next) return;
    visible = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => visible,
    setModifierHeld: (next) => {
      if (held === next) return;
      held = next;
      stopDeadline();
      stopDeadline = () => {};
      frozen = null;
      if (!next) {
        setVisible(false);
        return;
      }
      stopDeadline = deadlineStore(deadlineAfter(delayMs)).subscribe(() => setVisible(true));
    },
    order: (liveKeys) => {
      if (!visible) return liveKeys;
      frozen ??= liveKeys.slice(0, THREAD_JUMP_SLOTS);
      return frozen;
    },
  };
}

/** The hint for the row `index` (0-based), in the shortcut's own spelling on each platform. */
function threadJumpHintLabel(index: number, platform: "ios" | "android"): string {
  return platform === "ios" ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

/** Labels by row key for the first nine keys of `order`. */
export function threadJumpHintLabels(
  order: ReadonlyArray<string>,
  platform: "ios" | "android",
): ReadonlyMap<string, string> {
  return new Map(
    order
      .slice(0, THREAD_JUMP_SLOTS)
      .map((key, index) => [key, threadJumpHintLabel(index, platform)] as const),
  );
}
