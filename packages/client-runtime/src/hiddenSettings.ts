import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { msg } from "gt-i18n";

const HIDDEN_SETTINGS_PHRASE = "i love slop";

export const hiddenSettingsTitle = msg("REALLY EARLY BE WARNED");

/** Settings search opens the hidden Labs section when the whole query is its phrase. */
export function isHiddenSettingsPhrase(query: string): boolean {
  return normalizeSearchText(query) === HIDDEN_SETTINGS_PHRASE;
}

export interface HiddenSettingsState {
  readonly hiddenSettingsUnlocked: boolean;
  readonly foldBackgroundUpdates: boolean;
  /** On for any connected environment. The phone apps leave it out: they only follow each one. */
  readonly captainsEnabled?: boolean;
}

/** True while a hidden setting is on. The section then stays, so there is a way to turn it off. */
export function hiddenSettingInUse(settings: HiddenSettingsState): boolean {
  return settings.foldBackgroundUpdates || settings.captainsEnabled === true;
}

export function hiddenSettingsVisible(settings: HiddenSettingsState): boolean {
  return settings.hiddenSettingsUnlocked || hiddenSettingInUse(settings);
}
