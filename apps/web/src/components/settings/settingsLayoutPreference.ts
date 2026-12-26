import * as Schema from "effect/Schema";

import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

/**
 * How the settings page is laid out in the workspace.
 * - focus: the settings sections take the thread list's place until you go back.
 * - overview: a start page lists every section, and each section opens on its own.
 */
export const SETTINGS_LAYOUTS = ["focus", "overview"] as const;
export type SettingsLayout = (typeof SETTINGS_LAYOUTS)[number];

const STORAGE_KEY = "t3code:settings-layout";
const DEFAULT_LAYOUT: SettingsLayout = "focus";
const SettingsLayoutSchema = Schema.Literals(SETTINGS_LAYOUTS);

/** The settings sections stand in the sidebar, over the thread list. */
export function settingsTakeSidebar(layout: SettingsLayout) {
  return layout !== "overview";
}

export function readSettingsLayout(): SettingsLayout {
  return readLocalStorageValue(STORAGE_KEY, DEFAULT_LAYOUT, SettingsLayoutSchema);
}

export function useSettingsLayout() {
  return useLocalStorage<SettingsLayout, SettingsLayout>(
    STORAGE_KEY,
    DEFAULT_LAYOUT,
    SettingsLayoutSchema,
  );
}
