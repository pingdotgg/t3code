// apps/web recentThreadSwitcher.logic and recentThreadVisits.logic: Ctrl+Tab's recent threads.

export interface SwitcherOpen {
  readonly order: readonly string[];
  readonly highlight: number;
  readonly shown: boolean;
  readonly covered: boolean;
}

export type SwitcherEvent =
  | { type: "tab"; backwards: boolean }
  | { type: "show" }
  | { type: "commit" }
  | { type: "choose"; index: number }
  | { type: "cancel" };

export interface SwitcherResult {
  readonly state: SwitcherOpen | null;
  readonly switchTo: string | null;
}

interface OpenOptions {
  readonly backwards: boolean;
  readonly covered: boolean;
  readonly ownCount: number;
}

const closed: SwitcherResult = { state: null, switchTo: null };

export function openSwitcher(order: readonly string[], options: OpenOptions): SwitcherResult {
  if (order.length === 0 || (order.length === 1 && !options.covered)) return closed;
  const highlight = options.covered
    ? 0
    : options.backwards
      ? options.ownCount >= 2
        ? options.ownCount - 1
        : order.length - 1
      : 1;
  return { state: { order, highlight, shown: false, covered: options.covered }, switchTo: null };
}

export function tapTarget(order: readonly string[], options: OpenOptions): string | null {
  const { state } = openSwitcher(order, options);
  return state === null ? null : updateSwitcher(state, { type: "commit" }).switchTo;
}

export function updateSwitcher(state: SwitcherOpen, event: SwitcherEvent): SwitcherResult {
  const count = state.order.length;
  switch (event.type) {
    case "tab": {
      const highlight = state.highlight + (event.backwards ? -1 : 1);
      return {
        state: { ...state, highlight: (highlight + count) % count, shown: true },
        switchTo: null,
      };
    }
    case "show":
      return { state: { ...state, shown: true }, switchTo: null };
    case "commit":
      return choose(state, state.highlight);
    case "choose":
      return choose(state, event.index);
    case "cancel":
      return closed;
  }
}

function choose(state: SwitcherOpen, index: number): SwitcherResult {
  const key = state.order[index];
  if (key === undefined || (index === 0 && !state.covered)) return closed;
  return { state: null, switchTo: key };
}

/** A key-down while the list is open. The list lasts while Ctrl is held, as it was opened. */
export function switcherKeyEvent(
  press: {
    readonly key: string;
    readonly ctrlKey: boolean;
    readonly shiftKey: boolean;
  },
  command: string | null,
): SwitcherEvent | null {
  if (press.key === "Escape") return { type: "cancel" };
  // Ctrl's key-up was missed, such as when it was released over another window.
  if (!press.ctrlKey) return { type: "commit" };
  if (command === "thread.recent.next") return { type: "tab", backwards: false };
  if (command === "thread.recent.previous") return { type: "tab", backwards: true };
  if (press.key === "Tab") return { type: "tab", backwards: press.shiftKey };
  if (press.key === "Enter") return { type: "commit" };
  return null;
}

export const RECENT_THREAD_LIMIT = 10;

interface RecentThreadFillCandidate {
  readonly key: string;
  readonly recentUse: number;
}

/** Visits come first and are never cut; fill candidates top the list up to the limit. */
export function recentThreadList(
  visits: readonly string[],
  visibleKeys: ReadonlySet<string>,
  fill: readonly RecentThreadFillCandidate[] | (() => readonly RecentThreadFillCandidate[]),
): { readonly keys: readonly string[]; readonly ownCount: number } {
  const keys = visits.filter((key) => visibleKeys.has(key));
  const ownCount = keys.length;
  if (ownCount >= RECENT_THREAD_LIMIT) return { keys, ownCount };
  const candidates = typeof fill === "function" ? fill() : fill;
  const seen = new Set(keys);
  for (const candidate of candidates.toSorted((a, b) => b.recentUse - a.recentUse)) {
    if (keys.length >= RECENT_THREAD_LIMIT) break;
    if (seen.has(candidate.key) || !visibleKeys.has(candidate.key)) continue;
    seen.add(candidate.key);
    keys.push(candidate.key);
  }
  return { keys, ownCount };
}
