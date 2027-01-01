import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { requireNativeModule } from "expo";
import { getNativeLocales } from "gt-react-native";
import { Platform } from "react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

/** iOS keeps a Region set apart from the language out of the language list; else undefined. */
function deviceRegionLocale(): string | undefined {
  if (Platform.OS !== "ios") return undefined;
  try {
    return requireNativeModule<{ currentLocaleIdentifier?(): string }>(
      "T3NativeControls",
    ).currentLocaleIdentifier?.();
  } catch {
    return undefined;
  }
}

/** The catalog and number format for the saved `language`; unset means English. */
export const savedLanguageLocales = (language: string | undefined) =>
  resolveLocaleSelection(
    language ?? DEFAULT_LOCALE,
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    deviceRegionLocale(),
  );
