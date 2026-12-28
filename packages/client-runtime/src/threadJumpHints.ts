import { deadlineAfter, deadlineStore, type ClockStore } from "./clock.ts";

/** Matches the desktop sidebar, so a quick ⌘N never flashes the hints. */
const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;

const THREAD_JUMP_SLOTS = 9;

/**
 * The row a jump shortcut (0-based `index`) opens. Like browser tabs, the ninth always opens the
 * last row, and a number past the end opens the last row too.
 */
export function threadJumpRowKey(order: ReadonlyArray<string>, index: number): string | null {
  return (index < THREAD_JUMP_SLOTS - 1 ? order[index] : undefined) ?? order.at(-1) ?? null;
}

/** The numbered rows in order: the first eight, then the last. */
export function threadJumpRowKeys(order: ReadonlyArray<string>): ReadonlyArray<string> {
  return order.length <= THREAD_JUMP_SLOTS
    ? order
    : [...order.slice(0, THREAD_JUMP_SLOTS - 1), ...order.slice(-1)];
}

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
      frozen ??= threadJumpRowKeys(liveKeys);
      return frozen;
    },
  };
}

/** The hint for the row `index` (0-based), in the shortcut's own spelling on each platform. */
function threadJumpHintLabel(index: number, platform: "ios" | "android"): string {
  return platform === "ios" ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

/** Labels by row key for the rows of `order` that have a number. */
export function threadJumpHintLabels(
  order: ReadonlyArray<string>,
  platform: "ios" | "android",
): ReadonlyMap<string, string> {
  return new Map(
    threadJumpRowKeys(order).map(
      (key, index) => [key, threadJumpHintLabel(index, platform)] as const,
    ),
  );
}
