import {
  formatDiagnosticsDuration as formatLocaleDiagnosticsDuration,
  formatProcessName,
} from "@t3tools/client-runtime/server-diagnostics";
import { graphemePrefix } from "@t3tools/shared/graphemes";

import { getFormattingLocale } from "../../i18n/runtime";

export const formatDiagnosticsDuration = (value: number): string =>
  formatLocaleDiagnosticsDuration(value, getFormattingLocale());

export function formatShortProcessName(process: {
  readonly command: string;
  readonly name?: string;
}): string {
  const name = formatProcessName(process);
  return name.length <= 42 ? name : `${graphemePrefix(name, 39)}...`;
}
