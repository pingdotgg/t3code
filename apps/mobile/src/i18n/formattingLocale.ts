import { createContext, use } from "react";

import { DEFAULT_LOCALE } from "./locales";

export const FormattingLocaleContext = createContext(DEFAULT_LOCALE);

export function useFormattingLocale(): string {
  return use(FormattingLocaleContext);
}
