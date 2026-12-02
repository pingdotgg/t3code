import { useAtomValue } from "@effect/atom-react";
import { ProjectIconColor } from "@t3tools/contracts";
import {
  DEFAULT_MOBILE_THEME_ID,
  getMobileThemeVariables,
  type MobileThemeAppearance,
  themeColorWithAlpha,
} from "@t3tools/shared/mobileTheme";
import { useSyncExternalStore } from "react";
import { Appearance } from "nitro-ui-renderer";

import { preferencesAtom } from "../state/preferences.ts";
import type { ThemeId } from "../state/preferences.logic.ts";
import {
  materialYouPaletteToMobileThemeVariables,
  readSystemColorPalettes,
} from "./materialYou.ts";

// Not theme variables in apps/mobile either: its adaptive Tailwind pairs (600 light, 400 dark),
// the composer shadow, and GitHub's syntax palette from EnrichedMarkdownText.
const FIXED = {
  light: {
    composerShadow: "rgba(0, 0, 0, 0.15)",
    composerSendDisabled: "rgba(0, 0, 0, 0.09)",
    done: "#007a55",
    working: "#0084d1",
    warning: "#bb4d00",
    online: "#009966",
    merged: "#7f22fe",
    input: "#4f39f6",
    request: "#c800de",
    draft: "#bb4d00",
    closed: "#ec003f",
    syntax: {
      keyword: "#cf222e",
      string: "#0a3069",
      number: "#0550ae",
      constant: "#0550ae",
      comment: "#6e7781",
      function: "#8250df",
      type: "#953800",
      property: "#0550ae",
      tag: "#116329",
      attribute: "#0550ae",
    },
  },
  dark: {
    composerShadow: "rgba(0, 0, 0, 0.35)",
    composerSendDisabled: "rgba(255, 255, 255, 0.14)",
    done: "#5ee9b5",
    working: "#00bcff",
    warning: "#ffb86a",
    online: "#00d492",
    merged: "#a684ff",
    input: "#a3b3ff",
    request: "#f4a8ff",
    draft: "#ffd230",
    closed: "#ff637e",
    syntax: {
      keyword: "#ff7b72",
      string: "#a5d6ff",
      number: "#79c0ff",
      constant: "#79c0ff",
      comment: "#8b949e",
      function: "#d2a8ff",
      type: "#ffa657",
      property: "#79c0ff",
      tag: "#7ee787",
      attribute: "#79c0ff",
    },
  },
} as const;

/** apps/mobile's theme tokens for a color theme, under the names Nitro's components use. */
function buildTheme(themeId: ThemeId, appearance: MobileThemeAppearance) {
  const baseVariables = getMobileThemeVariables(
    themeId === "material-you" ? DEFAULT_MOBILE_THEME_ID : themeId,
    appearance,
  );
  const systemPalettes = themeId === "material-you" ? readSystemColorPalettes() : null;
  const v =
    themeId === "material-you" && systemPalettes !== null
      ? materialYouPaletteToMobileThemeVariables(
          systemPalettes[appearance],
          appearance,
          baseVariables,
        )
      : baseVariables;
  // Clerk's profile pages keep its build-time palette (the default theme) under any app theme.
  const clerk = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance);
  return {
    /** Every theme variable, for roles with no name here (the markdown palette). */
    variables: v,
    clerkPage: clerk["--color-sheet-solid"],
    clerkForeground: clerk["--color-foreground"],
    clerkForegroundMuted: clerk["--color-foreground-muted"],
    clerkBorder: clerk["--color-border"],
    appearance,
    screen: v["--color-screen"],
    screenClear: themeColorWithAlpha(v["--color-screen"], 0),
    sheet: v["--color-sheet"],
    card: v["--color-card"],
    groupedCard: v["--color-grouped-card"],
    foreground: v["--color-foreground"],
    secondary: v["--color-foreground-secondary"],
    tertiary: v["--color-foreground-tertiary"],
    muted: v["--color-foreground-muted"],
    border: v["--color-border"],
    borderSubtle: v["--color-border-subtle"],
    secondaryFill: v["--color-secondary"],
    secondaryFillForeground: v["--color-secondary-foreground"],
    separator: v["--color-separator"],
    subtle: v["--color-subtle"],
    warningBackground: v["--color-warning"],
    warningBorder: v["--color-warning-border"],
    warningForeground: v["--color-warning-foreground"],
    danger: v["--color-danger-foreground"],
    dangerBackground: v["--color-danger"],
    dangerBorder: v["--color-danger-border"],
    primary: v["--color-primary"],
    primaryForeground: v["--color-primary-foreground"],
    prominentAction: v["--color-prominent-action"],
    prominentActionForeground: v["--color-prominent-action-foreground"],
    userBubble: v["--color-user-bubble"],
    userBubbleForeground: v["--color-user-bubble-foreground"],
    codeBackground: v["--color-md-code-bg"],
    placeholder: v["--color-placeholder"],
    icon: v["--color-icon"],
    iconMuted: v["--color-icon-muted"],
    chevron: v["--color-chevron"],
    inputBorder: v["--color-input-border"],
    glassFallback: v["--color-glass-fallback"],
    glassSurface: v["--color-glass-surface"],
    cardAlt: v["--color-card-alt"],
    subtleStrong: v["--color-subtle-strong"],
    splitSelection: themeColorWithAlpha(
      v["--color-foreground"],
      appearance === "dark" ? 0.14 : 0.08,
    ),
    iconSubtle: v["--color-icon-subtle"],
    inputBackground: v["--color-input"],
    primaryText: v["--color-primary-text"],
    secondaryButton: v["--color-secondary"],
    secondaryButtonForeground: v["--color-secondary-foreground"],
    ...FIXED[appearance],
  };
}

export type Theme = ReturnType<typeof buildTheme>;

const cache = new Map<string, Theme>();

export function themeFor(themeId: ThemeId, appearance: MobileThemeAppearance): Theme {
  const key = `${themeId}:${appearance}`;
  let theme = cache.get(key);
  if (theme === undefined) {
    theme = buildTheme(themeId, appearance);
    cache.set(key, theme);
  }
  return theme;
}

const appearanceListeners = new Set<() => void>();
let observedAppearance: ReturnType<typeof Appearance.getColorScheme> | undefined;
let nativeAppearanceSubscription:
  | ReturnType<typeof Appearance.addOnColorSchemeChangedListener>
  | undefined;

function subscribeAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener);
  if (nativeAppearanceSubscription === undefined) {
    nativeAppearanceSubscription = Appearance.addOnColorSchemeChangedListener(() => {
      const appearance = Appearance.getColorScheme();
      if (observedAppearance === appearance) return;
      observedAppearance = appearance;
      for (const notify of appearanceListeners) notify();
    });
    observedAppearance = Appearance.getColorScheme();
  }
  return () => {
    appearanceListeners.delete(listener);
    if (appearanceListeners.size !== 0) return;
    nativeAppearanceSubscription?.remove();
    nativeAppearanceSubscription = undefined;
    observedAppearance = undefined;
  };
}

function getAppearance() {
  return observedAppearance ?? Appearance.getColorScheme();
}

/** The chosen color theme for the current appearance, like apps/mobile's per-appearance themes. */
export function useTheme(): Theme {
  const appearance =
    useSyncExternalStore(subscribeAppearance, getAppearance) === "dark" ? "dark" : "light";
  const themeId = useAtomValue(preferencesAtom, (preferences) =>
    appearance === "dark" ? preferences.darkThemeId : preferences.lightThemeId,
  );
  return themeFor(themeId, appearance);
}

// apps/mobile's project monogram colors: Tailwind 500, on a 15% tint of itself.
const PROJECT_ICON_COLORS: Record<ProjectIconColor, string> = {
  gray: "#6b7280",
  red: "#ef4444",
  orange: "#f97316",
  amber: "#f59e0b",
  yellow: "#eab308",
  lime: "#84cc16",
  green: "#22c55e",
  emerald: "#10b981",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  sky: "#0ea5e9",
  blue: "#3b82f6",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  purple: "#a855f7",
  fuchsia: "#d946ef",
  pink: "#ec4899",
  rose: "#f43f5e",
};

/** apps/mobile's projectMonogramColor: a stable hue from the project's name. */
function projectMonogramColor(title: string): ProjectIconColor {
  const seed = title.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectChipColors(
  title: string,
  color?: ProjectIconColor,
): { background: string; foreground: string } {
  const foreground = PROJECT_ICON_COLORS[color ?? projectMonogramColor(title)];
  return { background: `${foreground}26`, foreground };
}
