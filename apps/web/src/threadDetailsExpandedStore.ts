import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

import { createMemoryStorage } from "./lib/storage";

export type ThreadDetailsExpandableSection = "pullRequests" | "issues";

const THREAD_DETAILS_EXPANDED_KEY_PREFIX = "t3code:thread-details-expanded:v1:";
const SECTIONS: ReadonlyArray<ThreadDetailsExpandableSection> = ["pullRequests", "issues"];

const fallbackStorage = createMemoryStorage();
const memoryOverrides = new Map<string, boolean>();
const listenersByKey = new Map<string, Set<() => void>>();

function storageKey(ref: ScopedThreadRef, section: ThreadDetailsExpandableSection): string {
  return `${THREAD_DETAILS_EXPANDED_KEY_PREFIX}${scopedThreadKey(ref)}:${section}`;
}

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    const storage = window.localStorage;
    return typeof storage?.getItem === "function" &&
      typeof storage?.setItem === "function" &&
      typeof storage?.removeItem === "function"
      ? storage
      : null;
  } catch {
    return null;
  }
}

function readKey(key: string): boolean {
  const override = memoryOverrides.get(key);
  if (override !== undefined) return override;
  const storage = browserStorage();
  if (!storage) return fallbackStorage.getItem(key) === "1";
  try {
    return storage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function notifyKey(key: string): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function writeKey(key: string, expanded: boolean): void {
  const storage = browserStorage();
  if (!storage) {
    if (expanded) fallbackStorage.setItem(key, "1");
    else fallbackStorage.removeItem(key);
    notifyKey(key);
    return;
  }
  try {
    if (expanded) storage.setItem(key, "1");
    else storage.removeItem(key);
    memoryOverrides.delete(key);
  } catch {
    memoryOverrides.set(key, expanded);
  }
  notifyKey(key);
}

function subscribeKey(key: string | null, listener: () => void): () => void {
  if (key === null) return () => {};
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByKey.delete(key);
  };
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null) {
      memoryOverrides.clear();
      for (const listeners of listenersByKey.values()) {
        for (const listener of listeners) listener();
      }
      return;
    }
    if (!event.key.startsWith(THREAD_DETAILS_EXPANDED_KEY_PREFIX)) return;
    memoryOverrides.delete(event.key);
    notifyKey(event.key);
  };
  window.addEventListener("storage", handleStorage);
  import.meta.hot?.dispose(() => window.removeEventListener("storage", handleStorage));
}

export function useThreadDetailsExpanded(
  ref: ScopedThreadRef | null,
  section: ThreadDetailsExpandableSection,
): boolean {
  const key = ref === null ? null : storageKey(ref, section);
  return useSyncExternalStore(
    (onStoreChange) => subscribeKey(key, onStoreChange),
    () => (key === null ? false : readKey(key)),
    () => false,
  );
}

export function readThreadDetailsExpanded(
  ref: ScopedThreadRef,
  section: ThreadDetailsExpandableSection,
): boolean {
  return readKey(storageKey(ref, section));
}

export function setThreadDetailsExpanded(
  ref: ScopedThreadRef,
  section: ThreadDetailsExpandableSection,
  expanded: boolean,
): void {
  writeKey(storageKey(ref, section), expanded);
}

export function removeThreadDetailsExpanded(ref: ScopedThreadRef): void {
  for (const section of SECTIONS) {
    writeKey(storageKey(ref, section), false);
  }
}

export function moveThreadDetailsExpanded(from: ScopedThreadRef, to: ScopedThreadRef): void {
  for (const section of SECTIONS) {
    if (readThreadDetailsExpanded(from, section)) setThreadDetailsExpanded(to, section, true);
  }
  removeThreadDetailsExpanded(from);
}
