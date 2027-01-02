import { Hct, argbFromHex, hexFromArgb } from "@material/material-color-utilities";
import {
  iconTileColor,
  type MobileThemeAppearance,
  type MobileThemeVariables,
  themeColorWithAlpha,
} from "@t3tools/shared/mobileTheme";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../platform/native.ts";

export interface MaterialYouPalette {
  readonly primary: string;
  readonly onPrimary: string;
  readonly primaryContainer: string;
  readonly onPrimaryContainer: string;
  readonly inversePrimary: string;
  readonly secondaryContainer: string;
  readonly onSecondaryContainer: string;
  readonly tertiary: string;
  readonly tertiaryContainer: string;
  readonly onTertiaryContainer: string;
  readonly surface: string;
  readonly onSurface: string;
  readonly onSurfaceVariant: string;
  readonly surfaceContainer: string;
  readonly surfaceContainerHigh: string;
  readonly surfaceContainerHighest: string;
  readonly surfaceContainerLow: string;
  readonly surfaceContainerLowest: string;
  readonly errorContainer: string;
  readonly onErrorContainer: string;
  readonly outline: string;
  readonly outlineVariant: string;
  readonly scrim: string;
}

export interface MaterialYouPalettes {
  readonly light: MaterialYouPalette;
  readonly dark: MaterialYouPalette;
}

export function isSystemColorsAvailable(): boolean {
  if (Platform.OS !== "android") return false;
  try {
    return t3Platform().isSystemColorsAvailable();
  } catch {
    return false;
  }
}

export function readSystemColorPalettes(): MaterialYouPalettes | null {
  if (!isSystemColorsAvailable()) return null;
  try {
    const raw = t3Platform().getSystemColorPalettesJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MaterialYouPalettes>;
    if (!parsed.light || !parsed.dark) return null;
    return { light: parsed.light, dark: parsed.dark };
  } catch {
    return null;
  }
}

/** apps/mobile's materialTone: the color's Material hue and chroma at another tone. */
function materialTone(color: string, tone: number): string {
  const match = /^#([\da-f]{6})$/iu.exec(color);
  if (!match?.[1]) return color;
  const source = Hct.fromInt(argbFromHex(match[1]));
  return hexFromArgb(Hct.from(source.hue, source.chroma, tone).toInt());
}

export function materialYouPaletteToMobileThemeVariables(
  palette: MaterialYouPalette,
  appearance: MobileThemeAppearance,
  base: MobileThemeVariables,
): MobileThemeVariables {
  const dark = appearance === "dark";
  const userBubble = dark ? materialTone(palette.inversePrimary, 30) : palette.primary;
  const userBubbleForeground = dark ? materialTone(palette.inversePrimary, 90) : palette.onPrimary;
  const markdownBody = materialTone(palette.onSurfaceVariant, dark ? 90 : 10);

  return {
    ...base,
    "--color-screen": palette.surface,
    "--color-sheet": themeColorWithAlpha(palette.surfaceContainerLow, 0.98),
    "--color-sheet-solid": palette.surfaceContainerLow,
    "--color-card": palette.surfaceContainer,
    "--color-grouped-card": palette.surfaceContainer,
    "--color-card-alt": palette.surfaceContainerHigh,
    "--color-card-translucent": themeColorWithAlpha(palette.surfaceContainer, 0.8),
    "--color-thread-canvas": palette.surfaceContainerLow,
    "--color-thread-selected": palette.surfaceContainer,
    "--color-thread-selected-foreground": palette.onSurface,
    "--color-thread-selected-foreground-muted": palette.onSurfaceVariant,
    "--color-thread-hover": palette.surfaceContainerHigh,
    "--color-row-hover": palette.surfaceContainerHigh,
    "--color-composer-panel": themeColorWithAlpha(palette.surfaceContainerLow, dark ? 0.92 : 0.88),
    "--color-composer-surface": themeColorWithAlpha(
      palette.surfaceContainerHigh,
      dark ? 0.9 : 0.94,
    ),
    "--color-composer-border": themeColorWithAlpha(palette.outlineVariant, dark ? 0.34 : 0.46),
    "--color-foreground": palette.onSurface,
    "--color-foreground-secondary": palette.onSurfaceVariant,
    "--color-foreground-muted": palette.onSurfaceVariant,
    "--color-foreground-tertiary": themeColorWithAlpha(palette.onSurfaceVariant, 0.58),
    "--color-border": themeColorWithAlpha(palette.outlineVariant, dark ? 0.5 : 0.65),
    "--color-focus": palette.primary,
    "--color-border-subtle": themeColorWithAlpha(palette.outlineVariant, dark ? 0.34 : 0.46),
    "--color-separator": themeColorWithAlpha(palette.outlineVariant, dark ? 0.24 : 0.34),
    "--color-subtle": themeColorWithAlpha(palette.onSurface, 0.05),
    "--color-subtle-strong": themeColorWithAlpha(palette.onSurface, 0.1),
    "--color-icon-tile": iconTileColor(
      palette.surfaceContainer,
      themeColorWithAlpha(palette.onSurface, 0.1),
    ),
    "--color-inline-skill-background": themeColorWithAlpha(palette.tertiaryContainer, 0.52),
    "--color-inline-skill-border": themeColorWithAlpha(palette.tertiary, 0.38),
    "--color-inline-skill-foreground": palette.onTertiaryContainer,
    "--color-primary": palette.primary,
    "--color-primary-foreground": palette.onPrimary,
    "--color-primary-text": palette.primary,
    "--color-primary-shadow": themeColorWithAlpha(palette.scrim, dark ? 0.22 : 0.18),
    "--color-secondary": palette.secondaryContainer,
    "--color-secondary-foreground": palette.onSecondaryContainer,
    "--color-secondary-border": themeColorWithAlpha(palette.outlineVariant, dark ? 0.42 : 0.56),
    "--color-switch-active-track": palette.primary,
    "--color-switch-active-thumb": palette.onPrimary,
    "--color-switch-inactive-track": palette.surfaceContainerHighest,
    "--color-switch-inactive-thumb": palette.outline,
    "--color-danger": palette.errorContainer,
    "--color-danger-border": themeColorWithAlpha(palette.onErrorContainer, dark ? 0.42 : 0.5),
    "--color-danger-foreground": palette.onErrorContainer,
    "--color-update": palette.primaryContainer,
    "--color-update-foreground": palette.onPrimaryContainer,
    "--color-input": palette.surfaceContainerLowest,
    "--color-input-border": themeColorWithAlpha(palette.outline, dark ? 0.42 : 0.5),
    "--color-sidebar-search": palette.surfaceContainerLowest,
    "--color-placeholder": themeColorWithAlpha(palette.onSurface, 0.62),
    "--color-icon": palette.onSurface,
    "--color-icon-muted": palette.onSurfaceVariant,
    "--color-icon-subtle": themeColorWithAlpha(palette.onSurfaceVariant, 0.68),
    "--color-header": palette.surfaceContainerHigh,
    "--color-header-foreground": palette.onSurface,
    "--color-header-border": themeColorWithAlpha(palette.outlineVariant, dark ? 0.36 : 0.48),
    "--color-glass-surface": themeColorWithAlpha(palette.surfaceContainerHigh, dark ? 0.78 : 0.72),
    "--color-glass-fallback": themeColorWithAlpha(palette.surfaceContainerHigh, dark ? 0.9 : 0.94),
    "--color-glass-tint": themeColorWithAlpha(palette.primaryContainer, dark ? 0.24 : 0.18),
    "--color-status-bar": palette.surfaceContainerLow,
    "--color-md-body": markdownBody,
    "--color-md-strong": markdownBody,
    "--color-md-link": palette.primary,
    "--color-md-blockquote-border": themeColorWithAlpha(palette.primary, dark ? 0.34 : 0.26),
    "--color-md-blockquote-bg": themeColorWithAlpha(palette.primaryContainer, dark ? 0.14 : 0.2),
    "--color-md-code-bg": themeColorWithAlpha(palette.onSurface, dark ? 0.08 : 0.06),
    "--color-md-code-text": palette.onSurface,
    "--color-md-user-code-bg": themeColorWithAlpha(userBubbleForeground, dark ? 0.18 : 0.22),
    "--color-md-user-code-text": userBubbleForeground,
    "--color-md-user-fence-bg": themeColorWithAlpha(userBubbleForeground, dark ? 0.14 : 0.18),
    "--color-md-user-fence-text": userBubbleForeground,
    "--color-md-hr": themeColorWithAlpha(palette.outlineVariant, dark ? 0.48 : 0.6),
    "--color-user-bubble": userBubble,
    "--color-user-bubble-foreground": userBubbleForeground,
    "--color-user-bubble-foreground-muted": themeColorWithAlpha(userBubbleForeground, 0.78),
    "--color-user-bubble-skill-foreground": userBubbleForeground,
    "--color-backdrop": themeColorWithAlpha(palette.scrim, dark ? 0.48 : 0.22),
    "--color-drawer": palette.surface,
    "--color-drawer-foreground": palette.onSurface,
    "--color-drawer-foreground-muted": palette.onSurfaceVariant,
    "--color-drawer-border": themeColorWithAlpha(palette.outlineVariant, dark ? 0.36 : 0.48),
    "--color-drawer-shadow": themeColorWithAlpha(palette.scrim, dark ? 0.32 : 0.12),
    "--color-dot-separator": themeColorWithAlpha(palette.onSurface, 0.2),
    "--color-wordmark": palette.onSurface,
    "--color-chevron": themeColorWithAlpha(palette.onSurface, 0.2),
  };
}
