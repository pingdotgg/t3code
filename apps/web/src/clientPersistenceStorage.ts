import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts/settings";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
/** Settings only Better T3 has, each with its own place in this browser's storage. */
const OWN_SETTING_STORAGE_KEYS = {
  usageDither: "t3code:dithering",
  boringSidebarStatusSections: "t3code:folder-status-sections",
} as const satisfies Partial<Record<keyof ClientSettings, string>>;
const OWN_SETTINGS = Object.entries(OWN_SETTING_STORAGE_KEYS) as ReadonlyArray<
  [keyof typeof OWN_SETTING_STORAGE_KEYS, string]
>;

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

// The desktop app around this frontend is T3 Code's own. It saves only settings it knows, so the
// ones Better T3 adds are kept here as well.
export async function readDesktopClientSettings(
  bridge: Pick<DesktopBridge, "getClientSettings">,
): Promise<ClientSettings | null> {
  const settings = await bridge.getClientSettings();
  if (settings === null) return null;
  const own: Partial<Record<keyof typeof OWN_SETTING_STORAGE_KEYS, boolean>> = {};
  for (const [setting, storageKey] of OWN_SETTINGS) {
    const saved = getLocalStorageItem(storageKey, Schema.Boolean);
    if (saved !== null) own[setting] = saved;
  }
  return { ...settings, ...own };
}

export async function writeDesktopClientSettings(
  bridge: Pick<DesktopBridge, "setClientSettings">,
  settings: ClientSettings,
): Promise<void> {
  await bridge.setClientSettings(settings);
  for (const [setting, storageKey] of OWN_SETTINGS) {
    setLocalStorageItem(storageKey, settings[setting], Schema.Boolean);
  }
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (!hasWindow()) {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_SETTINGS_STORAGE_KEY || event.key === null) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  return () => target.removeEventListener("storage", handleStorage);
}
