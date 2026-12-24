import {
  formatBytes as formatLocaleBytes,
  formatFixed as formatLocaleFixed,
} from "@t3tools/client-runtime/server-diagnostics";

import { getFormattingLocale } from "../i18n/runtime";

export const formatFixed = (value: number, digits: number): string =>
  formatLocaleFixed(value, digits, getFormattingLocale());

export const formatBytes = (value: number): string =>
  formatLocaleBytes(value, getFormattingLocale());
