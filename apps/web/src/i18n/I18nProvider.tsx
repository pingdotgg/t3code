import { GTProvider } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { getFormattingLocale, getI18nSnapshot, persistGTLocale, subscribeI18n } from "./runtime";

const reloadToSetting = (state: { readonly locale: string }) => persistGTLocale(state.locale);

const countFormatters = new Map<string, Intl.NumberFormat>();

export function formatCount(value: number, locale?: string): string {
  const key = locale ?? "";
  let formatter = countFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    countFormatters.set(key, formatter);
  }
  return formatter.format(value);
}

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const { locale, translations } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  return (
    <GTProvider locale={locale} translations={translations} _reload={reloadToSetting}>
      {children}
    </GTProvider>
  );
}
