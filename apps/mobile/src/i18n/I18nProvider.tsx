import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { useAtomValue } from "@effect/atom-react";
import { getNativeLocales, GTProvider, useLocale } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { DEFAULT_LOCALE, resolveLanguagePreference, SUPPORTED_LOCALES } from "./locales";

import "./messages";

export function useLanguagePreference(): string {
  return resolveLanguagePreference(useAtomValue(mobilePreferencesAtom));
}

/** Translates the app into the saved language. Mounted once in App. */
export function I18nProvider(props: { readonly children: ReactNode }) {
  const { catalogLocale, formattingLocale } = resolveLocaleSelection(
    useLanguagePreference(),
    // The device languages, not GT's getLocale(): that answers with the language on screen.
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  return (
    <GTProvider locale={catalogLocale} fallback={<View className="flex-1 bg-screen" />}>
      <DisplayedLocale catalogLocale={catalogLocale} formattingLocale={formattingLocale}>
        {props.children}
      </DisplayedLocale>
    </GTProvider>
  );
}

/**
 * GT keeps the current language on screen while another one's catalog loads, or when it fails to.
 * Dates follow the language on screen, not the one that was asked for.
 */
function DisplayedLocale(props: {
  readonly catalogLocale: string;
  readonly formattingLocale: string;
  readonly children: ReactNode;
}) {
  const displayedLocale = useLocale();
  const [formattingLocale, setFormattingLocale] = useState(props.formattingLocale);
  if (displayedLocale === props.catalogLocale && formattingLocale !== props.formattingLocale) {
    setFormattingLocale(props.formattingLocale);
  }
  return (
    <FormattingLocaleContext value={formattingLocale}>{props.children}</FormattingLocaleContext>
  );
}
