import { diffCountFormat, formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { GTProvider } from "gt-react";
import { createContext, use, useSyncExternalStore, type ReactNode } from "react";

import { getFormattingLocale, getWordLocale, subscribeI18n } from "./runtime";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

export function useWordLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getWordLocale);
}

const DiffCountFormatContext = createContext(formatDiffCount);

/** Diff counts in the formatting locale. Context, so a list of rows adds no store subscriptions. */
export function useDiffCountFormat(): (count: number) => string {
  return use(DiffCountFormatContext);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  const formatCount = diffCountFormat(useFormattingLocale());
  return (
    <GTProvider>
      <DiffCountFormatContext value={formatCount}>{children}</DiffCountFormatContext>
    </GTProvider>
  );
}
