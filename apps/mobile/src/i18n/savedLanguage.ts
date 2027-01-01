import { resolveLocaleSelection, toSystemLocaleTag } from "@t3tools/client-runtime/locales";
import { requireNativeModule } from "expo";
import { getNativeLocales } from "gt-react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

function regionalLocale(nativeLocale: string | undefined): string | undefined {
  if (nativeLocale === undefined) return undefined;
  const { hourCycleOverride } = requireNativeModule<{
    hourCycleOverride(): "h12" | "h23" | null;
  }>("T3NativeControls");
  return toSystemLocaleTag(nativeLocale, hourCycleOverride() ?? undefined);
}

/** The catalog and regional formats for the saved `language`; unset means English. */
export const savedLanguageLocales = (language: string | undefined) => {
  // The device's own locale, with its region, comes first.
  const nativeLocales = getNativeLocales();
  return resolveLocaleSelection(
    language ?? DEFAULT_LOCALE,
    nativeLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    regionalLocale(nativeLocales[0]),
  );
};
