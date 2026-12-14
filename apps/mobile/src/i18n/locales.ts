import { resolveLocale } from "@t3tools/client-runtime/locales";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { getNativeLocales } from "gt-react-native";
import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const DEFAULT_UI_LANGUAGE = DEFAULT_CLIENT_SETTINGS.uiLanguage;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

export function settingsLanguageToCatalogPreference(language?: "en" | "zh-CN" | "system") {
  const effective = language ?? DEFAULT_UI_LANGUAGE;
  return effective === "zh-CN" ? "zh" : effective;
}

export function resolveLanguagePreference(
  preferences: AsyncResult.AsyncResult<{ readonly uiLanguage?: "en" | "zh-CN" | "system" }>,
): string {
  return settingsLanguageToCatalogPreference(
    AsyncResult.isSuccess(preferences) ? preferences.value.uiLanguage : undefined,
  );
}

export function resolveSavedCatalogLocale(
  language: Parameters<typeof settingsLanguageToCatalogPreference>[0],
) {
  const preference = settingsLanguageToCatalogPreference(language);
  return preference === "system"
    ? resolveLocale(preference, getNativeLocales(), SUPPORTED_LOCALES, DEFAULT_LOCALE)
    : preference;
}

export function resolveSavedUiLocale(
  language: Parameters<typeof settingsLanguageToCatalogPreference>[0],
) {
  return resolveSavedCatalogLocale(language) === "zh" ? "zh-CN" : "en";
}
