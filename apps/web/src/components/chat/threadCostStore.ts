import { useSyncExternalStore } from "react";

import type { ThreadTotals } from "./ThreadDetailsTotals.logic";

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
