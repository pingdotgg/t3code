import { GTProvider, useLocale } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { getFormattingLocale, subscribeI18n } from "./runtime";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

/** The formatting locale, or the UI language where that leaves formats to the host. */
export function useRegionalLocale(): string {
  const language = useLocale();
  return useFormattingLocale() ?? language;
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  return <GTProvider>{children}</GTProvider>;
}
