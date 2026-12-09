import { useSyncExternalStore } from "react";

import type { LiveTokens, LiveTurn, ThreadTotals } from "./ThreadDetailsTotals.logic";

/**
 * Remembers each thread's last computed cost so the sidebar can show it for threads that are not
 * open. Shell summaries carry no token data, so a thread appears here once it has been opened.
 */
export interface SavedThreadCost {
  readonly usd: number;
  readonly tokens: number;
  readonly approx: boolean;
  readonly at: number;
}

const STORAGE_KEY = "custom-ui:thread-costs:v1";
const MAX_ENTRIES = 2000;

let entries: Record<string, SavedThreadCost> = (() => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, SavedThreadCost>;
  } catch {
    return {};
  }
})();
const listeners = new Set<() => void>();
let writeTimer: ReturnType<typeof setTimeout> | null = null;

function persist() {
  if (writeTimer !== null) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      const keys = Object.keys(entries);
      if (keys.length > MAX_ENTRIES) {
        const keep = keys.toSorted((a, b) => entries[b]!.at - entries[a]!.at).slice(0, MAX_ENTRIES);
        entries = Object.fromEntries(keep.map((key) => [key, entries[key]!]));
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // Storage can be unavailable; costs then last for this session only.
    }
  }, 500);
}

export function saveThreadCost(key: string, next: Omit<SavedThreadCost, "at">) {
  const previous = entries[key];
  if (
    previous &&
    previous.tokens === next.tokens &&
    previous.approx === next.approx &&
    Math.abs(previous.usd - next.usd) < 0.005
  ) {
    return;
  }
  entries = { ...entries, [key]: { ...next, at: Date.now() } };
  for (const listener of listeners) listener();
  persist();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useSavedThreadCost(key: string): SavedThreadCost | null {
  return useSyncExternalStore(
    subscribe,
    () => entries[key] ?? null,
    () => null,
  );
}

/** Totals of subagent threads, reported by their rows so the parent card can add them up. */
let reported: ReadonlyMap<string, ThreadTotals> = new Map();

export function reportThreadTotals(key: string, next: ThreadTotals) {
  const previous = reported.get(key);
  if (
    previous &&
    previous.totalTokens === next.totalTokens &&
    previous.turns === next.turns &&
    previous.partial === next.partial
  ) {
    return;
  }
  reported = new Map(reported).set(key, next);
  for (const listener of listeners) listener();
}

export function useReportedTotals(): ReadonlyMap<string, ThreadTotals> {
  return useSyncExternalStore(
    subscribe,
    () => reported,
    () => reported,
  );
}

/**
 * Running sum of a turn's model requests. The provider's live snapshot is only the latest request,
 * and a new request is recognised by its input size changing. Requests seen before this card
 * opened are not recoverable, so a late start counts only what it watched.
 */
interface LiveState {
  base: LiveTokens;
  last: LiveTokens;
  updatedAt: number;
}

const liveStates = new Map<string, LiveState>();
let liveEstimates: ReadonlyMap<string, LiveTokens> = new Map();

export function observeLiveTurns(turns: ReadonlyArray<LiveTurn>) {
  let changed = false;
  const next = new Map(liveEstimates);
  for (const turn of turns) {
    const updatedAt = Date.parse(turn.usage.updatedAt);
    const state = liveStates.get(turn.id);
    if (state && updatedAt <= state.updatedAt) continue;
    const last: LiveTokens = {
      inputTokens: turn.usage.inputTokens,
      cachedInputTokens: turn.usage.cachedInputTokens,
      outputTokens: turn.usage.outputTokens,
    };
    const base = state
      ? state.last.inputTokens === last.inputTokens
        ? state.base
        : {
            inputTokens: state.base.inputTokens + state.last.inputTokens,
            cachedInputTokens: state.base.cachedInputTokens + state.last.cachedInputTokens,
            outputTokens: state.base.outputTokens + state.last.outputTokens,
          }
      : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    liveStates.set(turn.id, { base, last, updatedAt });
    next.set(turn.id, {
      inputTokens: base.inputTokens + last.inputTokens,
      cachedInputTokens: base.cachedInputTokens + last.cachedInputTokens,
      outputTokens: base.outputTokens + last.outputTokens,
    });
    changed = true;
  }
  if (!changed) return;
  liveEstimates = next;
  for (const listener of listeners) listener();
}

export function useLiveEstimates(): ReadonlyMap<string, LiveTokens> {
  return useSyncExternalStore(
    subscribe,
    () => liveEstimates,
    () => liveEstimates,
  );
}
