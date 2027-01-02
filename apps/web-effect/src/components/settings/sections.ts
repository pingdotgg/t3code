import { msg } from "gt-i18n";

import type { SettingsPageEnd, SettingsPageGap, SettingsPageWidth } from "../../ui/Settings.ts";

// Section metadata the app shell and palette need, apart from registry.ts so importing it does
// not pull every settings page into the main bundle.

/** The About page's link to the welcome screen, which leaves settings. */
export const WELCOME_SECTION = "welcome";

/** Settings sections that live in their own file, keyed by route section id. */
export const REGISTERED_SETTINGS_SECTION_LABELS: Readonly<Record<string, string>> = {
  chat: msg("Chat"),
  diffs: msg("Diffs"),
  voice: msg("Voice"),
  labs: msg("Labs"),
  "open-source-licenses": msg("Open source licenses"),
  connections: msg("Connections"),
  access: msg("Sharing & access"),
  devices: msg("Devices"),
  secrets: msg("Secrets"),
  "source-control": msg("Source control & issues"),
  browser: msg("Browser"),
  "snap-shot": msg("SnapShots"),
  threads: msg("Threads"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
  // Renamed pages that redirect (beta → labs, integrations → browser, storage → maintenance);
  // kept for the palette, which lists every route section.
  beta: msg("Beta"),
  integrations: msg("Browser"),
  storage: msg("Maintenance"),
};

/**
 * Pages wider than apps/web's readable column, as each page's SettingsPageContainer `width`.
 * The shell lays the scope sentence and alerts out at the same width as the page under them.
 */
export const SETTINGS_SECTION_WIDTHS: Readonly<Record<string, SettingsPageWidth>> = {
  diagnostics: "expanded",
};

export function settingsSectionWidth(id: string): SettingsPageWidth {
  return SETTINGS_SECTION_WIDTHS[id] ?? "readable";
}

/**
 * The shell draws the scope sentence in its own column above the page, whose `pt-6` follows it.
 * apps/web draws it as the page's first child, so the space under it is the page's own gap:
 * gap-8 (32px), Diagnostics' gap-10 and a project's gap-6. This bottom padding makes up the rest.
 */
export function settingsScopeSpacing(
  id: string,
  projectScoped: boolean,
): { readonly gap: SettingsPageGap; readonly end: SettingsPageEnd } {
  if (id === "diagnostics") return { gap: "loose", end: "sm" };
  if (id === "projects" && projectScoped) return { gap: "tight", end: "none" };
  return { gap: "default", end: "xs" };
}
