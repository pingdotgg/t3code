import { useAtomValue } from "@effect/atom-react";
import { ProjectIconColor } from "@t3tools/contracts/project";
import {
  DEFAULT_MOBILE_THEME_ID,
  findCustomMobileTheme,
  PROJECT_ICON_COLORS,
  flattenThemeColor,
  getMobileThemeVariables,
  iconTileColor,
  type MobileThemeAppearance,
  type MobileThemeVariables,
  themeColorWithAlpha,
  themeColorWithContrast,
} from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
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
    workingHalo: "rgba(0, 166, 244, 0.25)",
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
    workingHalo: "rgba(0, 188, 255, 0.25)",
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

const ANDROID_CARD_TEXT_ROLES = [
  "--color-foreground-secondary",
  "--color-foreground-muted",
  "--color-placeholder",
  "--color-primary-text",
] as const;

/** Mirrors apps/mobile's mobileThemeVariables.ts Android chrome & card derivation. */
function applyAndroidThemeVariables(
  variables: MobileThemeVariables,
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  const usesDefaultPalette = themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you";
  const frame = themeColorWithAlpha(
    variables[usesDefaultPalette ? "--color-row-hover" : "--color-drawer"],
    1,
  );
  const screen = variables["--color-screen"];
  const groupedCard =
    appearance === "dark"
      ? themeColorWithContrast(
          variables["--color-grouped-card"],
          [screen, flattenThemeColor(frame, screen)],
          1.2,
        )
      : variables["--color-grouped-card"];
  const readableOnCard = (role: (typeof ANDROID_CARD_TEXT_ROLES)[number]) =>
    [role, themeColorWithContrast(variables[role], groupedCard)] as const;
  return {
    ...variables,
    ...Object.fromEntries(ANDROID_CARD_TEXT_ROLES.map(readableOnCard)),
    "--color-header": frame,
    "--color-header-foreground": variables["--color-drawer-foreground"],
    "--color-drawer": screen,
    "--color-grouped-card": groupedCard,
    "--color-icon-tile": iconTileColor(groupedCard, variables["--color-subtle-strong"]),
    "--color-composer-surface": themeColorWithAlpha(
      groupedCard,
      appearance === "dark" ? 0.94 : 0.96,
    ),
  };
}

/** Mirrors apps/mobile's mobileThemeVariables.ts: the default light sidebar is the grey frame. */
function applyIosThemeVariables(
  variables: MobileThemeVariables,
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  const usesDefaultPalette = themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you";
  if (!usesDefaultPalette || appearance !== "light") return variables;
  return {
    ...variables,
    "--color-drawer": themeColorWithAlpha(variables["--color-row-hover"], 1),
    "--color-drawer-foreground-muted": variables["--color-foreground-muted"],
  };
}

/** Mirrors apps/mobile's withVisibleSelection: a selected row stays visible on the drawer. */
function withVisibleSelection(variables: MobileThemeVariables): MobileThemeVariables {
  const selected = themeColorWithContrast(
    flattenThemeColor(variables["--color-thread-selected"], variables["--color-drawer"]),
    flattenThemeColor(variables["--color-drawer"], variables["--color-screen"]),
    1.2,
  );
  return {
    ...variables,
    "--color-thread-selected": selected,
    "--color-thread-selected-foreground": themeColorWithContrast(
      variables["--color-thread-selected-foreground"],
      selected,
    ),
    "--color-thread-selected-foreground-muted": themeColorWithContrast(
      variables["--color-thread-selected-foreground-muted"],
      selected,
    ),
  };
}

/** apps/mobile's theme tokens for a color theme, under the names Nitro's components use. */
function buildTheme(
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
  customThemes: ReadonlyArray<ThemeDefinition>,
) {
  const baseVariables = getMobileThemeVariables(
    themeId === "material-you" ? DEFAULT_MOBILE_THEME_ID : themeId,
    appearance,
    customThemes,
  );
  const systemPalettes = themeId === "material-you" ? readSystemColorPalettes() : null;
  const materialYou = themeId === "material-you" && systemPalettes !== null;
  const resolved = materialYou
    ? materialYouPaletteToMobileThemeVariables(
        systemPalettes[appearance],
        appearance,
        baseVariables,
      )
    : baseVariables;
  // Material You keeps its palette's own selection roles, as it does in apps/mobile.
  const v =
    Platform.OS !== "android"
      ? withVisibleSelection(applyIosThemeVariables(resolved, themeId, appearance))
      : themeId === "material-you"
        ? resolved
        : withVisibleSelection(applyAndroidThemeVariables(resolved, themeId, appearance));
  // Clerk's profile pages keep its build-time palette (the default theme) under any app theme.
  const clerk = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance);
  return {
    /** Every theme variable, for roles with no name here (the markdown palette). */
    variables: v,
    /** Whether the wallpaper palette applied, so chrome follows apps/mobile's Material You math. */
    materialYou,
    clerkPage: clerk["--color-sheet-solid"],
    clerkForeground: clerk["--color-foreground"],
    clerkForegroundMuted: clerk["--color-foreground-muted"],
    clerkBorder: clerk["--color-border"],
    appearance,
    header: flattenThemeColor(v["--color-header"], v["--color-screen"]),
    headerForeground: v["--color-header-foreground"],
    composerSurface: v["--color-composer-surface"],
    composerBorder: v["--color-composer-border"],
    screen: v["--color-screen"],
    drawer: v["--color-drawer"],
    drawerForeground: v["--color-drawer-foreground"],
    drawerForegroundMuted: v["--color-drawer-foreground-muted"],
    drawerBorder: v["--color-drawer-border"],
    threadSelected: v["--color-thread-selected"],
    threadSelectedForeground: v["--color-thread-selected-foreground"],
    threadSelectedForegroundMuted: v["--color-thread-selected-foreground-muted"],
    screenClear: themeColorWithAlpha(v["--color-screen"], 0),
    sheet: v["--color-sheet"],
    sheetSolid: v["--color-sheet-solid"],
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
    secondaryFillBorder: v["--color-secondary-border"],
    separator: v["--color-separator"],
    dotSeparator: v["--color-dot-separator"],
    subtle: v["--color-subtle"],
    warningBackground: v["--color-warning"],
    warningBorder: v["--color-warning-border"],
    warningForeground: v["--color-warning-foreground"],
    danger: v["--color-danger-foreground"],
    dangerBackground: v["--color-danger"],
    dangerBorder: v["--color-danger-border"],
    primary: v["--color-primary"],
    switchActiveTrack: v["--color-switch-active-track"],
    switchActiveThumb: v["--color-switch-active-thumb"],
    switchInactiveTrack: v["--color-switch-inactive-track"],
    switchInactiveThumb: v["--color-switch-inactive-thumb"],
    primaryForeground: v["--color-primary-foreground"],
    prominentAction: v["--color-prominent-action"],
    prominentActionForeground: v["--color-prominent-action-foreground"],
    userBubble: v["--color-user-bubble"],
    userBubbleForeground: v["--color-user-bubble-foreground"],
    userBubbleForegroundMuted: v["--color-user-bubble-foreground-muted"],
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
    iconTile: v["--color-icon-tile"],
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

const customCache = new WeakMap<ThemeDefinition, Map<MobileThemeAppearance, Theme>>();

/** Themes are kept by id, and added ones by their definition, which an edit replaces. */
export function themeFor(
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
  customThemes: ReadonlyArray<ThemeDefinition>,
): Theme {
  const custom = findCustomMobileTheme(themeId, customThemes);
  if (custom !== undefined) {
    let themes = customCache.get(custom);
    if (themes === undefined) {
      themes = new Map();
      customCache.set(custom, themes);
    }
    let theme = themes.get(appearance);
    if (theme === undefined) {
      theme = buildTheme(themeId, appearance, customThemes);
      themes.set(appearance, theme);
    }
    return theme;
  }
  const key = `${themeId}:${appearance}`;
  let theme = cache.get(key);
  if (theme === undefined) {
    theme = buildTheme(themeId, appearance, customThemes);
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
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  return themeFor(themeId, appearance, customThemes);
}

/** apps/mobile's projectMonogramColor: a stable hue from the project's name. */
function projectMonogramColor(title: string): ProjectIconColor {
  // Same mapping as en-US, but Hermes on Android routes the locale-aware call through Java (~5 ms each).
  const seed = title.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

/** A project chip's colours; `opacity` fades the chip's tint along with a dimmed row. */
export function projectChipColors(
  title: string,
  color?: ProjectIconColor,
  opacity = 1,
): { background: string; foreground: string } {
  const foreground = PROJECT_ICON_COLORS[color ?? projectMonogramColor(title)];
  return { background: colorWithAlpha(foreground, Math.round(0x26 * opacity) / 255), foreground };
}

const alphaColors = new Map<number, Map<string, string>>();

/**
 * A colour at an opacity from 0 to 1, for tints drawn while rendering. Results are kept, so a
 * list row asking again allocates nothing.
 */
export function colorWithAlpha(color: string, alpha: number): string {
  let byColor = alphaColors.get(alpha);
  if (byColor === undefined) {
    byColor = new Map();
    alphaColors.set(alpha, byColor);
  }
  let result = byColor.get(color);
  if (result === undefined) {
    // Label colours come from the forge, so the set of colours is open-ended.
    if (byColor.size > 256) byColor.clear();
    result = themeColorWithAlpha(color, alpha);
    byColor.set(color, result);
  }
  return result;
}

/** Short icon-only bar on the screen surface: a quiet tonal pill, muted icons, full-contrast selection. */
function androidDockedNavColors(colors: MobileThemeVariables) {
  const containerColor = colors["--color-screen"];
  const indicatorColor = themeColorWithContrast(
    flattenThemeColor(colors["--color-secondary"], containerColor),
    containerColor,
    1.2,
  );
  return {
    containerColor,
    indicatorColor,
    selectedColor: flattenThemeColor(colors["--color-foreground"], indicatorColor),
    unselectedColor: themeColorWithContrast(
      flattenThemeColor(colors["--color-foreground-muted"], containerColor),
      containerColor,
      3,
    ),
  };
}

/** apps/mobile's docked bottom bar: a header-colored bar lifted by a faint foreground overlay. */
function materialYouDockedNavColors(colors: MobileThemeVariables) {
  const header = flattenThemeColor(colors["--color-header"], colors["--color-screen"]);
  const containerColor = flattenThemeColor(
    themeColorWithAlpha(colors["--color-header-foreground"], 0.05),
    header,
  );
  const indicatorColor = themeColorWithContrast(
    flattenThemeColor(colors["--color-secondary"], containerColor),
    containerColor,
    1.5,
  );
  return {
    containerColor,
    indicatorColor,
    selectedColor: themeColorWithContrast(
      flattenThemeColor(colors["--color-secondary-foreground"], indicatorColor),
      [indicatorColor, containerColor],
    ),
    unselectedColor: flattenThemeColor(colors["--color-header-foreground"], containerColor),
  };
}

/** Native popup menus: a grouped card over the page, with the selected row in the accent color. */
function androidMenuColors(v: MobileThemeVariables) {
  const screen = v["--color-screen"];
  const menuBg = flattenThemeColor(v["--color-grouped-card"], screen);
  return {
    menuBg,
    menuFg: flattenThemeColor(v["--color-foreground"], menuBg),
    menuMuted: flattenThemeColor(v["--color-foreground-muted"], menuBg),
    menuAccent: flattenThemeColor(v["--color-primary-text"], menuBg),
    menuAccentBg: flattenThemeColor(themeColorWithAlpha(v["--color-primary"], 0.16), menuBg),
    menuDanger: flattenThemeColor(v["--color-danger-foreground"], menuBg),
    menuBorder: flattenThemeColor(v["--color-border-subtle"], menuBg),
    menuPressed: flattenThemeColor(themeColorWithAlpha(v["--color-foreground"], 0.1), menuBg),
  };
}

/** Encodes Android native chrome & navigation colors matching apps/mobile's exact contrast math. */
export function buildAndroidChromeConfigJson(input: {
  readonly theme: Theme;
  readonly hasConnections: boolean;
  /** The app font's bundled assets, for native text such as menus; the system face when omitted. */
  readonly uiFont?: string | undefined;
  readonly uiFontMedium?: string | undefined;
}): string {
  const { theme, hasConnections } = input;
  const v = theme.variables;
  const screen = v["--color-screen"];
  const headerBg = flattenThemeColor(v["--color-header"], screen);
  const headerFg = flattenThemeColor(v["--color-header-foreground"], headerBg);
  const headerMuted = flattenThemeColor(v["--color-foreground-muted"], headerBg);
  const subtleBg = flattenThemeColor(v["--color-subtle"], headerBg);
  const borderColor = flattenThemeColor(v["--color-border"], headerBg);
  const docked = theme.materialYou ? materialYouDockedNavColors(v) : androidDockedNavColors(v);
  return JSON.stringify({
    dark: theme.appearance === "dark",
    headerBg,
    headerFg,
    headerMuted,
    screenBg: screen,
    subtleBg,
    borderColor,
    dockedContainer: docked.containerColor,
    dockedIndicator: docked.indicatorColor,
    dockedSelected: docked.selectedColor,
    dockedUnselected: docked.unselectedColor,
    actionBg: v["--color-primary"],
    actionFg: v["--color-primary-foreground"],
    inputText: flattenThemeColor(v["--color-foreground"], screen),
    inputPlaceholder: flattenThemeColor(v["--color-placeholder"], screen),
    inputCursor: flattenThemeColor(v["--color-focus"], screen),
    searchCursor: flattenThemeColor(v["--color-primary-text"], screen),
    prominentAction: v["--color-prominent-action"],
    prominentActionFg: v["--color-prominent-action-foreground"],
    ...androidMenuColors(v),
    uiFont: input.uiFont ?? "",
    uiFontMedium: input.uiFontMedium ?? "",
    hasConnections,
  });
}
