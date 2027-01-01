import { toSystemLocaleTag } from "@t3tools/client-runtime/locales";
import { T3Voice } from "app-t3voice";
import * as Atom from "effect/reactivity/Atom";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage, SUPPORTED_LOCALES } from "../i18n/messages.ts";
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

/** The device's own locale, whose region a chosen language formats with. */
function regionalLocale(): string | undefined {
  // Hermes reports it too, but drops the region override iOS keeps in `en_US@rg=czzzzz`.
  try {
    return toSystemLocaleTag(new T3Voice().regionalLocale());
  } catch {}
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {}
  return undefined;
}

function applySavedLanguage(language: string): void {
  // Launch waits for these native reads, so it makes only the one this setting needs.
  const chosen = SUPPORTED_LOCALES.includes(language);
  void applyLanguage(
    language,
    chosen ? [] : systemLocales(),
    chosen ? regionalLocale() : undefined,
  );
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

function applyPreferences(raw: string | undefined): void {
  const preferences = raw === undefined ? DEFAULT_PREFERENCES : decodePreferences(raw);
  if (preferences !== DEFAULT_PREFERENCES) appAtomRegistry.set(preferencesAtom, preferences);
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  applySavedLanguage(preferences.language);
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
  if (patch.language !== undefined) applySavedLanguage(patch.language);
  if (patch.connectionTracesEnabled !== undefined) {
    setConnectionTracesEnabled(patch.connectionTracesEnabled);
  }
  writes = writes
    .catch(() => undefined)
    .then(() => t3Platform().writeDocumentFile(PREFERENCES_FILE, encodePreferences(next)));
  return writes;
}
