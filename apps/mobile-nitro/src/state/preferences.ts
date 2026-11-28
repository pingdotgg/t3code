import { Atom } from "effect/reactivity";
import { Appearance } from "react-nitro-renderer";

import { t3Platform } from "../platform/native.ts";
import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  type Preferences,
} from "./preferences.logic.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * The RN app keeps these in its own SQLite store, not in client-runtime, so the trial keeps them as
 * a file beside its environment caches. Clearing client storage leaves it alone.
 */
const PREFERENCES_FILE = "preferences.json";

export const preferencesAtom = Atom.make<Preferences>(DEFAULT_PREFERENCES).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences"),
);

let loaded: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let changedBeforeLoad = false;

/** Reads the saved preferences and applies the theme. Call once at app start. */
export function loadPreferences(): Promise<void> {
  loaded ??= t3Platform()
    .readCacheFile(PREFERENCES_FILE)
    .catch(() => undefined)
    .then((raw) => {
      if (changedBeforeLoad) return;
      const preferences = decodePreferences(raw);
      appAtomRegistry.set(preferencesAtom, preferences);
      Appearance.setColorScheme(preferences.theme);
    });
  return loaded;
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  changedBeforeLoad = true;
  const next = { ...readPreferences(), ...patch };
  appAtomRegistry.set(preferencesAtom, next);
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  writes = writes
    .catch(() => undefined)
    .then(() => t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(next)));
  return writes;
}
