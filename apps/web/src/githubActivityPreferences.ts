import * as Schema from "effect/Schema";

import { useLocalStorage } from "./hooks/useLocalStorage";

/** Per-device preferences for the sidebar's GitHub activity graph. */
export const GITHUB_ACTIVITY_ENABLED_KEY = "t3code:github-activity:enabled";
export const GITHUB_ACTIVITY_PALETTE_KEY = "t3code:github-activity:palette";

export const GitHubActivityPalette = Schema.Literals(["theme", "green"]);
export type GitHubActivityPalette = typeof GitHubActivityPalette.Type;

export const DEFAULT_GITHUB_ACTIVITY_ENABLED = false;
export const DEFAULT_GITHUB_ACTIVITY_PALETTE: GitHubActivityPalette = "theme";

export function useGitHubActivityEnabled() {
  return useLocalStorage(
    GITHUB_ACTIVITY_ENABLED_KEY,
    DEFAULT_GITHUB_ACTIVITY_ENABLED,
    Schema.Boolean,
  );
}

export function useGitHubActivityPalette() {
  return useLocalStorage(
    GITHUB_ACTIVITY_PALETTE_KEY,
    DEFAULT_GITHUB_ACTIVITY_PALETTE,
    GitHubActivityPalette,
  );
}

const themeLevel = (percent: number) =>
  `color-mix(in oklab, var(--primary) ${percent}%, transparent)`;

/**
 * Cell colors for levels 0-4. "theme" follows the app's primary color; "green" is GitHub's
 * own scale, with its separate dark-mode ramp picked by the page's color-scheme.
 */
export const GITHUB_ACTIVITY_LEVELS: Record<GitHubActivityPalette, ReadonlyArray<string>> = {
  theme: [
    "color-mix(in oklab, var(--sidebar-foreground) 8%, transparent)",
    themeLevel(30),
    themeLevel(55),
    themeLevel(80),
    "var(--primary)",
  ],
  green: [
    "color-mix(in oklab, var(--sidebar-foreground) 8%, transparent)",
    "light-dark(#9be9a8, #0e4429)",
    "light-dark(#40c463, #006d32)",
    "light-dark(#30a14e, #26a641)",
    "light-dark(#216e39, #39d353)",
  ],
};
