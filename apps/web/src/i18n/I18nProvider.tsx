import { GTProvider, useMessages } from "gt-react";
import { useInsertionEffect, useSyncExternalStore, type ReactNode } from "react";

import { setCurrentMessages } from "./messages";
import { getFormattingLocale, getI18nSnapshot, subscribeI18n } from "./runtime";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

/** Hands the resolver of the language on screen to `m()`. Rendered under GT's provider. */
export function CurrentMessages() {
  const resolve = useMessages();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- m() resolves outside React; an insertion effect, so the effects of the commit that shows a language already resolve in it
  useInsertionEffect(() => {
    setCurrentMessages(resolve);
    return () => setCurrentMessages(undefined);
  }, [resolve]);
  return null;
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  // GT loads each catalog itself; the runtime has it cached before it names the locale here.
  return (
    <GTProvider locale={locale}>
      <CurrentMessages />
      {children}
    </GTProvider>
  );
}
