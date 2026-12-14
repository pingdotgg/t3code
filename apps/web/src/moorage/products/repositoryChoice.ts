import { useSyncExternalStore } from "react";

/**
 * The repositories a person switched on or off for the Pull requests and Issues pages, by key. Kept
 * in this browser and out of the address and the saved views, so those keep their meaning.
 */
const KEY = "moorage:repositories:v1";
type Chosen = Readonly<Record<string, boolean>>;
const listeners = new Set<() => void>();

function load(): Chosen {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "{}");
    if (typeof saved === "object" && saved !== null) return saved as Chosen;
  } catch {
    // A broken copy starts again from the defaults.
  }
  return {};
}

let chosen = load();

export function chooseRepositories(keys: ReadonlyArray<string>, shown: boolean) {
  chosen = { ...chosen, ...Object.fromEntries(keys.map((key) => [key, shown])) };
  globalThis.localStorage?.setItem(KEY, JSON.stringify(chosen));
  for (const listener of listeners) listener();
}

const LAST_KEY = "moorage:repositories-hidden:v1";

/** What the lists left out last time, for the moment before the folders are known. */
export function lastHiddenRepositories(): ReadonlyArray<string> {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(LAST_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

export function rememberHiddenRepositories(keys: ReadonlyArray<string>) {
  globalThis.localStorage?.setItem(LAST_KEY, JSON.stringify(keys));
}

export function useChosenRepositories(): Chosen {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => chosen,
    () => chosen,
  );
}
