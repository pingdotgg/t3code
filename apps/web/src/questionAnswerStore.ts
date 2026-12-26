import { Debouncer } from "@tanstack/react-pacer";
import {
  readSavedUserInputDrafts,
  removeEnvironmentUserInputDrafts,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

import { resolveStorage } from "./lib/storage";

/** `saved` with every entry this window changed from `previous` to `next`. */
function withChanges<T>(
  saved: Record<string, T>,
  previous: Record<string, T>,
  next: Record<string, T>,
  mergeEntry: (saved: T | undefined, previous: T | undefined, next: T) => T,
): Record<string, T> {
  const merged = new Map(Object.entries(saved));
  for (const key of Object.keys({ ...previous, ...next })) {
    if (next[key] === previous[key]) continue;
    if (Object.hasOwn(next, key))
      merged.set(key, mergeEntry(saved[key], previous[key], next[key]!));
    else merged.delete(key);
  }
  return Object.fromEntries(merged);
}

function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * A question stays open across a reload, so what the user entered for it has to as well. Open
 * windows keep their own answers and save only what they changed, so none undoes another's.
 */
function createSavedQuestionStore<T>(options: {
  readonly name: string;
  readonly read: (saved: unknown) => Record<string, T>;
  readonly mergeEntry: (saved: T | undefined, previous: T | undefined, next: T) => T;
}) {
  const storage = resolveStorage(browserStorage());
  const load = (): Record<string, T> => {
    try {
      const saved = storage.getItem(options.name);
      return options.read(JSON.parse(typeof saved === "string" ? saved : "{}"));
    } catch {
      return {};
    }
  };
  /** What this window last read or saved; where its state differs is its own unsaved edit. */
  let synced = load();
  const store = create<Record<string, T>>(() => synced);
  const save = (keep = (merged: Record<string, T>) => merged) => {
    const state = store.getState();
    const merged = withChanges(load(), synced, state, options.mergeEntry);
    synced = state;
    storage.setItem(options.name, JSON.stringify(keep(merged)));
  };
  // Not only on `pagehide`: quitting the desktop app destroys its window without that event.
  const pendingSave = new Debouncer(() => save(), { wait: 300 });
  store.subscribe(() => pendingSave.maybeExecute());
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => pendingSave.flush());
  }
  const clearEnvironment = (environmentId: EnvironmentId) => {
    const keep = (answers: Record<string, T>) =>
      removeEnvironmentUserInputDrafts(answers, environmentId);
    store.setState(keep, true);
    pendingSave.cancel();
    // Also drops what other windows saved for it.
    save(keep);
  };
  return Object.assign(store, { clearEnvironment });
}

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = createSavedQuestionStore({
  name: "t3code:question-answers:v1",
  read: readSavedUserInputDrafts,
  mergeEntry: (saved = {}, previous = {}, next) =>
    withChanges(saved, previous, next, (_saved, _previous, answer) => answer),
});
export const usePendingUserInputQuestionIndex = createSavedQuestionStore<number>({
  name: "t3code:question-index:v1",
  read: (saved) =>
    Object.fromEntries(
      Object.entries(saved ?? {}).flatMap(([key, index]) =>
        Number.isSafeInteger(index) && index >= 0 ? [[key, index as number] as const] : [],
      ),
    ),
  mergeEntry: (_saved, _previous, index) => index,
});

export function clearQuestionAnswersEnvironment(environmentId: EnvironmentId): void {
  usePendingUserInputAnswers.clearEnvironment(environmentId);
  usePendingUserInputQuestionIndex.clearEnvironment(environmentId);
}
