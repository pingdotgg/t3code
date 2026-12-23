import { addChangesToUnreadPreferences } from "@t3tools/client-runtime/unread-preferences";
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
// Saves made since the launch read found no file. That read cannot tell a missing file from one it
// could not read, so the first write reads again before it replaces anything.
let unread: Partial<Preferences> | null = null;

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
    raw = undefined;
  }
  if (raw === undefined) unread = {};
  applyLoaded(raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw));
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

function applyLoaded(preferences: Preferences): void {
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
}

async function writePreferences(): Promise<void> {
  if (unread !== null) {
    // Unlike the launch read, this one rejects when the file is there but unreadable. The save
    // then fails, and the next one tries again with every change so far.
    const raw = await t3Platform().readCacheFile(PREFERENCES_FILE);
    if (raw !== undefined) {
      applyLoaded(addChangesToUnreadPreferences(decodePreferences(raw), unread));
    }
    unread = null;
  }
  await t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(readPreferences()));
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes it after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  if (unread !== null) unread = { ...unread, ...patch };
  appAtomRegistry.set(preferencesAtom, { ...readPreferences(), ...patch });
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  if (patch.language !== undefined) void applyLanguage(patch.language, systemLocales());
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
  writes = writes.catch(() => undefined).then(writePreferences);
  return writes;
}
