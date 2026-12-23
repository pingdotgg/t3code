import {
  readSavedUserInputDrafts,
  removeEnvironmentUserInputDrafts,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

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

/**
 * A question stays open across a reload, so what the user entered for it has to as well. Windows
 * share it: each saves only the requests it changed and takes over what another window saves.
 */
function createSavedQuestionStore<T>(name: string, read: (saved: unknown) => Record<string, T>) {
  const parse = (json: string | null): Record<string, T> => {
    try {
      return read(JSON.parse(json ?? "{}"));
    } catch {
      return {};
    }
  };
  const load = () => {
    try {
      return parse(window.localStorage.getItem(name));
    } catch {
      return {};
    }
  };
  const save = (saved: Record<string, T>) => {
    try {
      window.localStorage.setItem(name, JSON.stringify(saved));
    } catch {
      // Storage that is full or blocked: the answers last as long as this window.
    }
  };
  const store = create<Record<string, T>>(load);
  let fromOtherWindow = false;
  store.subscribe((state, previous) => {
    if (!fromOtherWindow) save(withChanges(load(), previous, state));
  });
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== name) return;
      fromOtherWindow = true;
      store.setState(
        (state) => withChanges(state, parse(event.oldValue), parse(event.newValue)),
        true,
      );
      fromOtherWindow = false;
    });
  }
  const clearEnvironment = (environmentId: EnvironmentId) =>
    store.setState((answers) => removeEnvironmentUserInputDrafts(answers, environmentId), true);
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
