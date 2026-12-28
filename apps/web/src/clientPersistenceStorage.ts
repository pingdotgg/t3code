import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ClientSettingsSchema,
  type ClientSettings,
  migrateClientSettingsDefaults,
} from "@t3tools/contracts/settings";
import { SavedClientSettings } from "@t3tools/shared/clientSettingsFile";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  return getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, StoredClientSettings);
}

/**
 * Settings saved before a change to The Hub's defaults pick up the new defaults as they load; a
 * value this build cannot read uses its default and the rest load.
 */
const StoredClientSettings = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    SavedClientSettings,
    SchemaTransformation.transform({
      decode: (stored) =>
        migrateClientSettingsDefaults(stored) as typeof SavedClientSettings.Encoded,
      encode: (settings): Record<string, unknown> => ({ ...settings }),
    }),
  ),
);

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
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
