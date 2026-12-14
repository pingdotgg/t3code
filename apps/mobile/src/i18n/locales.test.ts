import { nativeLanguageName, resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_LOCALE,
  DEFAULT_UI_LANGUAGE,
  SUPPORTED_LOCALES,
  resolveLanguagePreference,
  resolveSavedCatalogLocale,
  resolveSavedUiLocale,
  settingsLanguageToCatalogPreference,
} from "./locales";

describe("mobile cold-start i18n defaults", () => {
  it("keeps DEFAULT_LOCALE as English while defaulting unset uiLanguage to Simplified Chinese", () => {
    expect(DEFAULT_LOCALE).toBe("en");
    expect(DEFAULT_UI_LANGUAGE).toBe(DEFAULT_CLIENT_SETTINGS.uiLanguage);
    expect(DEFAULT_UI_LANGUAGE).toBe("zh-CN");
    expect(settingsLanguageToCatalogPreference(undefined)).toBe("zh");
    expect(resolveSavedCatalogLocale(undefined)).toBe("zh");
    expect(resolveSavedUiLocale(undefined)).toBe("zh-CN");
    expect(settingsLanguageToCatalogPreference("en")).toBe("en");
    expect(resolveSavedCatalogLocale("en")).toBe("en");
    expect(resolveSavedUiLocale("en")).toBe("en");
    expect(settingsLanguageToCatalogPreference("zh-CN")).toBe("zh");
    expect(resolveSavedCatalogLocale("zh-CN")).toBe("zh");
    expect(resolveSavedUiLocale("zh-CN")).toBe("zh-CN");
    expect(settingsLanguageToCatalogPreference("system")).toBe("system");
  });

  it("resolves loading and empty cold-start preferences to Simplified Chinese", () => {
    const whileLoading = resolveLanguagePreference(AsyncResult.initial());
    expect(whileLoading).toBe("zh");
    expect(
      resolveLocaleSelection(whileLoading, ["en-US"], SUPPORTED_LOCALES, DEFAULT_LOCALE),
    ).toEqual({ catalogLocale: "zh", formattingLocale: "zh" });

    const emptyPreferences = resolveLanguagePreference(AsyncResult.success({}));
    expect(emptyPreferences).toBe("zh");
    expect(nativeLanguageName(emptyPreferences)).toBe("简体中文");
    expect(
      resolveLocaleSelection(emptyPreferences, ["en-US"], SUPPORTED_LOCALES, DEFAULT_LOCALE),
    ).toEqual({ catalogLocale: "zh", formattingLocale: "zh" });
    expect(resolveLanguagePreference(AsyncResult.success({ uiLanguage: "en" }))).toBe("en");
  });
});
