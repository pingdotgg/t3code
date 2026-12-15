import { T3Voice } from "app-t3voice";
import { Atom } from "effect/reactivity";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage } from "../i18n/messages.ts";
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

export const preferencesLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences-loaded"),
);

/** The device's languages in preference order, for the "system" language setting. */
function systemLocales(): ReadonlyArray<string> {
  const locales: string[] = [];
  try {
    locales.push(...new T3Voice().preferredLocales());
  } catch {}
  // Android's T3Voice lists none; Hermes reports the device locale.
  try {
    locales.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {}
  return locales;
}

let loaded = false;
let writes: Promise<void> = Promise.resolve();

/**
 * Reads the saved preferences and applies the theme, once, before the app module loads. The
 * file is small and read synchronously, so the first render already has the saved shelves,
 * filters and theme, and nothing can save a preference before they are read.
 */
export function loadPreferences(): void {
  if (loaded) return;
  loaded = true;
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(PREFERENCES_FILE);
  } catch {
    // A failed read might hide an opt-out. An empty file decodes with telemetry off.
    raw = "";
  }
  const preferences = raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw);
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  void applyLanguage(preferences.language, systemLocales());
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  const next = { ...readPreferences(), ...patch };
  // The telemetry level shows and counts only after it is on disk, so a failed write neither
  // looks like a choice nor rides along with a later save.
  const { telemetryTier, telemetryTierUpdatedAt } = readPreferences();
  appAtomRegistry.set(preferencesAtom, { ...next, telemetryTier, telemetryTierUpdatedAt });
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  if (patch.language !== undefined) void applyLanguage(patch.language, systemLocales());
  const setsTelemetry =
    patch.telemetryTier !== undefined || patch.telemetryTierUpdatedAt !== undefined;
  writes = writes
    .catch(() => undefined)
    .then(() => {
      // A save that does not set the level writes the one committed when its turn comes, so it
      // cannot write back a level that an earlier save in the queue replaced.
      const committed = readPreferences();
      const telemetry = {
        telemetryTier: setsTelemetry ? next.telemetryTier : committed.telemetryTier,
        telemetryTierUpdatedAt: setsTelemetry
          ? next.telemetryTierUpdatedAt
          : committed.telemetryTierUpdatedAt,
      };
      return t3Platform()
        .writeCacheFile(PREFERENCES_FILE, encodePreferences({ ...next, ...telemetry }))
        .then(() => {
          if (setsTelemetry) {
            appAtomRegistry.set(preferencesAtom, { ...readPreferences(), ...telemetry });
          }
        });
    });
  return writes;
}
