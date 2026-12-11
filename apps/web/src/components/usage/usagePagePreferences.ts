import {
  DEFAULT_USAGE_PAGE_PREFERENCES,
  UsagePagePreferences,
  decodeUsagePagePreferencesJson,
  normalizeUsagePagePreferences,
} from "@t3tools/client-runtime/usage-preferences";
import { useSyncExternalStore } from "react";

import { setLocalStorageItem, subscribeLocalStorageKey } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";

export type { UsagePagePreferences };

let cachedRaw: string | null | undefined;
let currentPreferences: UsagePagePreferences = DEFAULT_USAGE_PAGE_PREFERENCES;
const listeners = new Set<() => void>();

function readUsagePagePreferences(): UsagePagePreferences {
  if (typeof window === "undefined") {
    return currentPreferences;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw !== cachedRaw) {
      cachedRaw = raw;
      currentPreferences =
        raw === null ? DEFAULT_USAGE_PAGE_PREFERENCES : decodeUsagePagePreferencesJson(raw);
    }
    return currentPreferences;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return currentPreferences;
  }
}

function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  const normalized = normalizeUsagePagePreferences(preferences);
  currentPreferences = normalized;
  try {
    setLocalStorageItem(STORAGE_KEY, normalized, UsagePagePreferences);
    if (typeof window !== "undefined") {
      cachedRaw = window.localStorage.getItem(STORAGE_KEY);
    }
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
  for (const listener of listeners) {
    listener();
  }
}

export function updateUsagePagePreferences(
  updater:
    | Partial<UsagePagePreferences>
    | ((current: UsagePagePreferences) => UsagePagePreferences),
): void {
  const current = readUsagePagePreferences();
  const next = typeof updater === "function" ? updater(current) : { ...current, ...updater };
  saveUsagePagePreferences(next);
}

function subscribeUsagePagePreferences(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  const unsubscribeStorage =
    typeof window === "undefined"
      ? undefined
      : subscribeLocalStorageKey(STORAGE_KEY, onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    unsubscribeStorage?.();
  };
}

export function useUsagePagePreferences(): UsagePagePreferences {
  return useSyncExternalStore(
    subscribeUsagePagePreferences,
    readUsagePagePreferences,
    readUsagePagePreferences,
  );
}
