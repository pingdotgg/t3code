import {
  readSavedUserInputDrafts,
  removeEnvironmentUserInputDrafts,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

import { createDeferredStorage } from "./lib/storage";

/** `target` with every request that changed from `previous` to `next`. */
function withChanges<T>(
  target: Record<string, T>,
  previous: Record<string, T>,
  next: Record<string, T>,
): Record<string, T> {
  const changed = new Map(Object.entries(target));
  for (const key of Object.keys({ ...previous, ...next })) {
    if (JSON.stringify(next[key]) === JSON.stringify(previous[key])) continue;
    if (Object.hasOwn(next, key)) changed.set(key, next[key]!);
    else changed.delete(key);
  }
  return Object.fromEntries(changed);
}

function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * A question stays open across a reload, so what the user entered for it has to as well. Windows
 * share it: each saves only the requests it changed and takes over what another window saves.
 */
function createSavedQuestionStore<T>(name: string, read: (saved: unknown) => Record<string, T>) {
  // Deferred, so typing never waits for storage.
  const storage = createDeferredStorage<Record<string, T>>(browserStorage(), () => {
    // Not the scheduled value: another window's change can have arrived since.
    const state = store.getState();
    const merged = withChanges(load(), synced, state);
    synced = state;
    return JSON.stringify(merged);
  });
  const load = (): Record<string, T> => {
    try {
      const saved = storage.getItem(name);
      return read(JSON.parse(typeof saved === "string" ? saved : "{}"));
    } catch {
      return {};
    }
  };
  /** What this window last read or saved; where its state differs is its own unsaved edit. */
  let synced = load();
  const store = create<Record<string, T>>(() => synced);
  store.subscribe((state) => storage.setItem(name, state));
  /** Other windows' changes, under this window's unsaved edits. Unchanged requests keep identity. */
  const takeOverSaved = () => {
    const saved = load();
    const state = store.getState();
    const merged = withChanges(saved, synced, state);
    synced = saved;
    store.setState(withChanges(state, state, merged), true);
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => void storage.flush());
    window.addEventListener("storage", (event) => {
      // A null key means storage was cleared.
      if (event.key === name || event.key === null) takeOverSaved();
    });
  }
  const clearEnvironment = (environmentId: EnvironmentId) => {
    takeOverSaved();
    store.setState((saved) => removeEnvironmentUserInputDrafts(saved, environmentId), true);
    storage.flush();
  };
  return Object.assign(store, { clearEnvironment });
}

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = createSavedQuestionStore(
  "t3code:question-answers:v1",
  readSavedUserInputDrafts,
);
export const usePendingUserInputQuestionIndex = createSavedQuestionStore(
  "t3code:question-index:v1",
  (saved) =>
    Object.fromEntries(
      Object.entries(saved ?? {}).flatMap(([key, index]) =>
        Number.isSafeInteger(index) && index >= 0 ? [[key, index as number] as const] : [],
      ),
    ),
);

export function clearQuestionAnswersEnvironment(environmentId: EnvironmentId): void {
  usePendingUserInputAnswers.clearEnvironment(environmentId);
  usePendingUserInputQuestionIndex.clearEnvironment(environmentId);
}
