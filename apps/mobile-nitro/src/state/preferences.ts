import { T3Voice } from "app-t3voice";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage, setNumericDatePattern } from "../i18n/messages.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { applyLoadedConnectionTraces, setConnectionTracesEnabled } from "./connectionTraces.ts";
import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  type Preferences,
} from "./preferences.logic.ts";
import { PREFERENCES_FILE, readPreferencesFile } from "./preferencesFile.ts";
import { appAtomRegistry } from "./registry.ts";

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

let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();

/**
 * Reads and applies the saved preferences, once. Launch waits for it before the app module loads, so
 * the first render already has the saved shelves, filters and theme, and nothing can save a
 * preference before they are read.
 */
export function loadPreferences(): Promise<void> {
  return (loading ??= readPreferencesFile().then(applyPreferences));
}

/** Reads the pattern in the background, so launch does not wait for it. Android has no such setting. */
function watchNumericDatePattern(): void {
  if (Platform.OS !== "ios") return;
  const refresh = async () => setNumericDatePattern(await t3Platform().numericDatePattern());
  void refresh();
  onAppStateChange((state) => {
    if (state === "active") void refresh();
  });
}

function applyPreferences(raw: string | undefined): void {
  const preferences = raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw);
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
  watchNumericDatePattern();
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function readPreferences(): Preferences {
  return appAtomRegistry.get(preferencesAtom);
}

/** Applies `patch` now and writes the file after any earlier save. */
export function savePreferences(patch: Partial<Preferences>): Promise<void> {
  const next = { ...readPreferences(), ...patch };
  appAtomRegistry.set(preferencesAtom, next);
  if (patch.theme !== undefined) Appearance.setColorScheme(patch.theme);
  if (patch.language !== undefined) void applyLanguage(patch.language, systemLocales());
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
  writes = writes
    .catch(() => undefined)
    .then(() => t3Platform().writeDocumentFile(PREFERENCES_FILE, encodePreferences(next)));
  return writes;
}
