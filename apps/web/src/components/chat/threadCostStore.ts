import { useSyncExternalStore } from "react";

import type { LiveTokens, LiveTurn } from "@t3tools/shared/threadSpend";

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

/**
 * Running sum of a turn's model requests. The provider's live snapshot is only the latest request,
 * and a new request is recognised by its input size changing. Requests seen before this card
 * opened are not recoverable, so a late start counts only what it watched. State is kept per
 * thread and dropped once a turn is no longer live, so it never outgrows the running turns.
 */
interface LiveState {
  base: LiveTokens;
  last: LiveTokens;
  updatedAt: number;
}

const liveStates = new Map<string, ReadonlyMap<string, LiveState>>();
let liveEstimates: ReadonlyMap<string, LiveTokens> = new Map();

export function observeLiveTurns(threadKey: string, turns: ReadonlyArray<LiveTurn>) {
  const previous = liveStates.get(threadKey) ?? new Map<string, LiveState>();
  const states = new Map<string, LiveState>();
  let changed = previous.size !== turns.length;
  for (const turn of turns) {
    const updatedAt = Date.parse(turn.usage.updatedAt);
    const state = previous.get(turn.id);
    if (state && updatedAt <= state.updatedAt) {
      states.set(turn.id, state);
      continue;
    }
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
    states.set(turn.id, { base, last, updatedAt });
    changed = true;
  }
  if (!changed) return;
  if (states.size === 0) liveStates.delete(threadKey);
  else liveStates.set(threadKey, states);
  const next = new Map<string, LiveTokens>();
  for (const threadStates of liveStates.values()) {
    for (const [id, { base, last }] of threadStates) {
      next.set(id, {
        inputTokens: base.inputTokens + last.inputTokens,
        cachedInputTokens: base.cachedInputTokens + last.cachedInputTokens,
        outputTokens: base.outputTokens + last.outputTokens,
      });
    }
  }
  liveEstimates = next;
  for (const listener of listeners) listener();
}

export function getLiveEstimates(): ReadonlyMap<string, LiveTokens> {
  return liveEstimates;
}

export function useLiveEstimates(): ReadonlyMap<string, LiveTokens> {
  return useSyncExternalStore(subscribe, getLiveEstimates, getLiveEstimates);
}
