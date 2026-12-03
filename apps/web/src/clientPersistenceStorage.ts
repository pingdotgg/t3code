import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const CLIENT_SETTINGS_EXPLICIT_KEYS_STORAGE_KEY = "t3code:client-settings-explicit-keys:v1";
const ExplicitClientSettingKeysSchema = Schema.Array(Schema.String);

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  return getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
}

function hasLocalStorage(): boolean {
  return (
    hasWindow() &&
    typeof window.localStorage?.getItem === "function" &&
    typeof window.localStorage?.setItem === "function"
  );
}

export function readBrowserClientSettingsExplicitKeys(): ReadonlyArray<string> {
  if (!hasLocalStorage()) {
    return [];
  }
  try {
    return (
      getLocalStorageItem(
        CLIENT_SETTINGS_EXPLICIT_KEYS_STORAGE_KEY,
        ExplicitClientSettingKeysSchema,
      ) ?? []
    );
  } catch {
    return [];
  }
}

export function writeBrowserClientSettingsExplicitKeys(keys: ReadonlySet<string>): void {
  if (!hasLocalStorage()) {
    return;
  }
  try {
    setLocalStorageItem(
      CLIENT_SETTINGS_EXPLICIT_KEYS_STORAGE_KEY,
      [...keys],
      ExplicitClientSettingKeysSchema,
    );
  } catch {
    // Ignore storage quota/availability errors for auxiliary explicit-key tracking.
  }
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (!hasWindow()) {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (
      event.key === CLIENT_SETTINGS_STORAGE_KEY ||
      event.key === CLIENT_SETTINGS_EXPLICIT_KEYS_STORAGE_KEY ||
      event.key === null
    ) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  return () => target.removeEventListener("storage", handleStorage);
}
