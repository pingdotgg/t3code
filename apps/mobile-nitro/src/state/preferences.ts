import { T3Voice } from "app-t3voice";
import { Atom } from "effect/reactivity";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { applyLoadedConnectionTraces, setConnectionTracesEnabled } from "./connectionTraces.ts";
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
let pendingEdits: Partial<Preferences> | undefined;

function applyLoadedPreferences(preferences: Preferences): void {
  appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
}

/**
 * Reads the saved preferences and applies the theme, once, before the app module loads. The
 * file is small and read synchronously so the first render can use the saved shelves,
 * filters and theme.
 */
export function loadPreferences(): void {
  if (loaded) return;
  loaded = true;
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(PREFERENCES_FILE);
  } catch {
    raw = undefined;
  }
  // Both native sync readers return undefined for a missing file and a failed read.
  if (raw === undefined) pendingEdits = {};
  applyLoadedPreferences(raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw));
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  if (pendingEdits !== undefined) pendingEdits = { ...pendingEdits, ...patch };
  const next = { ...readPreferences(), ...patch };
  appAtomRegistry.set(preferencesAtom, next);
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  if (patch.language !== undefined) void applyLanguage(patch.language, systemLocales());
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
  // A snapshot taken before recovery still contains defaults for the untouched settings.
  const snapshot = pendingEdits === undefined ? next : undefined;
  const save = writes.then(async () => {
    if (pendingEdits !== undefined) {
      // The async read rejects on failure. Include edits made while it was in flight.
      const raw = await t3Platform().readCacheFile(PREFERENCES_FILE);
      const edits = pendingEdits;
      pendingEdits = undefined;
      if (raw !== undefined) applyLoadedPreferences({ ...decodePreferences(raw), ...edits });
    }
    await t3Platform().writeCacheFile(
      PREFERENCES_FILE,
      encodePreferences(snapshot ?? readPreferences()),
    );
  });
  writes = save.catch(() => undefined);
  return save;
}
