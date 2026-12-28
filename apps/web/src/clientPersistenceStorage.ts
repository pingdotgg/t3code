import {
  ClientSettingsSchema,
  FinishedStepMarks,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
/** Settings only Better T3 has, each with its own place in this browser's storage. */
const OWN_SETTINGS: ReadonlyArray<OwnSetting> = [
  { name: "usageDither", storageKey: "t3code:dithering", schema: Schema.Boolean },
  {
    name: "boringSidebarStatusSections",
    storageKey: "t3code:folder-status-sections",
    schema: Schema.Boolean,
  },
  {
    name: "finishedStepMarks",
    storageKey: "t3code:finished-step-marks",
    schema: FinishedStepMarks,
  },
];
type OwnSetting = {
  [Name in keyof ClientSettings]: {
    readonly name: Name;
    readonly storageKey: string;
    readonly schema: Schema.Codec<ClientSettings[Name], unknown>;
  };
}["usageDither" | "boringSidebarStatusSections" | "finishedStepMarks"];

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
// ones Better T3 adds are kept here as well.
export async function readDesktopClientSettings(
  bridge: Pick<DesktopBridge, "getClientSettings">,
): Promise<ClientSettings | null> {
  const settings = await bridge.getClientSettings();
  if (settings === null) return null;
  const merged = { ...settings };
  for (const own of OWN_SETTINGS) {
    const saved = getLocalStorageItem<ClientSettings[typeof own.name], unknown>(
      own.storageKey,
      own.schema,
    );
    if (saved !== null) Object.assign(merged, { [own.name]: saved });
  }
  return merged;
}

export async function writeDesktopClientSettings(
  bridge: Pick<DesktopBridge, "setClientSettings">,
  settings: ClientSettings,
): Promise<void> {
  await bridge.setClientSettings(settings);
  for (const { name, storageKey, schema } of OWN_SETTINGS) {
    setLocalStorageItem<ClientSettings[typeof name], unknown>(storageKey, settings[name], schema);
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
