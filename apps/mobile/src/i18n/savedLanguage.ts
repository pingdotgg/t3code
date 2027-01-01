import { resolveLocaleSelection, toSystemLocaleTag } from "@t3tools/client-runtime/locales";
import { requireNativeModule } from "expo";
import { getNativeLocales } from "gt-react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

/** The device's own locale, whose region a chosen language formats with. */
function regionalLocale(): string {
  const device = requireNativeModule<{
    regionalLocale(): string;
    hourCycleOverride(): "h12" | "h23" | null;
  }>("T3NativeControls");
  return toSystemLocaleTag(device.regionalLocale(), device.hourCycleOverride() ?? undefined);
}

/** The catalog and regional formats for the saved `language`; unset means English. */
export const savedLanguageLocales = (language: string | undefined) =>
  resolveLocaleSelection(
    language ?? DEFAULT_LOCALE,
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    regionalLocale(),
  );
