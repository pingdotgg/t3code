import { useLocale } from "gt-react";

import { regionalLocale } from "./locales";

/**
 * The formatting locale read from GT's context, so it adds no store subscription: for components
 * mounted once per list row, and for the Wrapped story, which also runs without the web runtime.
 */
export function useRegionalLocale(): string {
  return regionalLocale(useLocale());
}
