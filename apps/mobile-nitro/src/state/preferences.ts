import { setClockFormat } from "@t3tools/client-runtime/clock-format";
import {
  type ProjectGroupingSettings,
  sameProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { T3Voice } from "app-t3voice";
import * as Atom from "effect/reactivity/Atom";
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

/** Keeps its value while other preferences change, so lists grouped by it stay as they are. */
export const projectGroupingAtom = Atom.make((get): ProjectGroupingSettings => {
  const { projectGroupingMode, projectGroupingOverrides } = get(preferencesAtom);
  return {
    sidebarProjectGroupingMode: projectGroupingMode,
    sidebarProjectGroupingOverrides: projectGroupingOverrides,
  };
}).pipe(Atom.withEquality(sameProjectGroupingSettings), Atom.withLabel("nitro:project-grouping"));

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
let written: Preferences = DEFAULT_PREFERENCES;

/** What the file holds, for undoing a change whose write failed. */
export const readWrittenPreferences = (): Preferences => written;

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
  const preferences = raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw);
  written = preferences;
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  setClockFormat(preferences.timestampFormat);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  const next = { ...readPreferences(), ...patch };
  if (patch.timestampFormat !== undefined) setClockFormat(patch.timestampFormat);
  appAtomRegistry.set(preferencesAtom, next);
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  if (patch.language !== undefined) void applyLanguage(patch.language, systemLocales());
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
  writes = writes
    .catch(() => undefined)
    .then(() => t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(next)))
    .then(() => {
      written = next;
    });
  return writes;
}
