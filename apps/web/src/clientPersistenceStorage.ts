import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts/settings";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const DITHERING_STORAGE_KEY = "t3code:dithering";

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  return getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, SavedClientSettings);
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
}

// The desktop app around this frontend is T3 Code's own. It saves only settings it knows, so the
// one Better T3 adds is kept here as well.
export async function readDesktopClientSettings(
  bridge: Pick<DesktopBridge, "getClientSettings">,
): Promise<ClientSettings | null> {
  const settings = await bridge.getClientSettings();
  const usageDither = getLocalStorageItem(DITHERING_STORAGE_KEY, Schema.Boolean);
  return settings === null || usageDither === null ? settings : { ...settings, usageDither };
}

export async function writeDesktopClientSettings(
  bridge: Pick<DesktopBridge, "setClientSettings">,
  settings: ClientSettings,
): Promise<void> {
  await bridge.setClientSettings(settings);
  setLocalStorageItem(DITHERING_STORAGE_KEY, settings.usageDither, Schema.Boolean);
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
