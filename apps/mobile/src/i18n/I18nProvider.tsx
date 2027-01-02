import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getLocale, GTProvider, setLocale } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { DEFAULT_LOCALE } from "./locales";
import { watchNumericDatePattern } from "./numericDatePattern";
import { savedLanguageLocales } from "./savedLanguage";

export function useLanguagePreference(): string {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.language ?? DEFAULT_LOCALE)
    : DEFAULT_LOCALE;
}

/** Translates the app into the saved language; "system" follows the device. Mounted once in App. */
export function I18nProvider(props: { readonly children: ReactNode }) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const waiting = AsyncResult.isInitial(preferences);
  const language = AsyncResult.isSuccess(preferences) ? preferences.value.language : undefined;
  const { catalogLocale, formattingLocale } = savedLanguageLocales(language);
  // A launch loads the saved language before App renders, and then draws at once.
  const [displayedFormat, setDisplayedFormat] = useState(() =>
    !waiting && getLocale() === catalogLocale ? formattingLocale : undefined,
  );
  const started = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds the foreground listener that re-reads the iOS Date Format setting.
  useEffect(() => watchNumericDatePattern(), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- GT's native store can start with a different language from the saved T3 preference.
  useEffect(() => {
    if (waiting) return;
    let cancelled = false;
    async function activate() {
      let next = formattingLocale;
      try {
        await setLocale(catalogLocale);
      } catch (error) {
        if (cancelled) return;
        console.warn("Could not load language", catalogLocale, error);
        if (started.current) return;
        await setLocale(DEFAULT_LOCALE);
        next = DEFAULT_LOCALE;
      }
      if (cancelled) return;
      started.current = true;
      setDisplayedFormat(next);
    }
    void activate();
    return () => {
      cancelled = true;
    };
  }, [waiting, catalogLocale, formattingLocale]);

  if (displayedFormat === undefined) return <View className="flex-1 bg-screen" />;
  return (
    <GTProvider fallback={<View className="flex-1 bg-screen" />}>
      <FormattingLocaleContext value={displayedFormat}>{props.children}</FormattingLocaleContext>
    </GTProvider>
  );
}
