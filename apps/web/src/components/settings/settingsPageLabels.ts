import { msg, type Msg } from "gt-react";

import { SETTINGS_SECTION_LABELS } from "./settingsSearch";

export const SETTINGS_LABEL = msg("Settings");

const PAGE_LABELS: Readonly<Record<string, string | Msg>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/open-source-licenses": msg("Open source licenses"),
};

/** The page's name, or null on the overview. */
export function settingsPageLabel(pathname: string): string | Msg | null {
  return PAGE_LABELS[pathname.replace(/\/+$/, "")] ?? null;
}
