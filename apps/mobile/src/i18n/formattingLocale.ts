import { createContext, use } from "react";

import { DEFAULT_LOCALE } from "./locales";

export const FormattingLocaleContext = createContext(DEFAULT_LOCALE);

export function useFormattingLocale(): string {
  return use(FormattingLocaleContext);
}

/** The device's first language; undefined leaves formatting to the host default. */
export const DeviceLocaleContext = createContext<string | undefined>(undefined);

export function useDeviceLocale(): string | undefined {
  return use(DeviceLocaleContext);
}
