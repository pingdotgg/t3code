import type { Preferences } from "../persistence/mobile-preferences";

export const MARKUP_INK_COLOR_PRESETS = [
  "crimson",
  "amber",
  "cyan",
  "lime",
  "magenta",
  "theme",
] as const;
export type MarkupInkColorPreset = (typeof MARKUP_INK_COLOR_PRESETS)[number];
export const DEFAULT_MARKUP_INK_COLOR = "crimson";
export const MARKUP_INK_COLOR_HEX = {
  crimson: "#E62440",
  amber: "#F59E0B",
  cyan: "#06B6D4",
  lime: "#84CC16",
  magenta: "#EC4899",
} as const;

export const MARKUP_STROKE_WEIGHTS = ["fine", "medium", "bold"] as const;
export type MarkupStrokeWeight = (typeof MARKUP_STROKE_WEIGHTS)[number];
export const DEFAULT_MARKUP_STROKE_WEIGHT = "medium";
export interface MarkupStrokeWidths {
  readonly min: number;
  readonly base: number;
  readonly max: number;
}
export const MARKUP_STROKE_WEIGHT_WIDTHS = {
  fine: { min: 2.4, base: 3.5, max: 5 },
  medium: { min: 4.2, base: 5.6, max: 7.8 },
  bold: { min: 6.4, base: 8.2, max: 11.2 },
} as const satisfies Record<MarkupStrokeWeight, MarkupStrokeWidths>;

export const MARKUP_FADE_HOLD_PRESETS = ["quick", "normal", "long"] as const;
export type MarkupFadeHoldPreset = (typeof MARKUP_FADE_HOLD_PRESETS)[number];
export const MARKUP_FADE_HOLD_MS = { quick: 650, normal: 1_100, long: 2_400 } as const;
export const DEFAULT_MARKUP_FADE_HOLD = "normal";
export const DEFAULT_MARKUP_HAPTICS_ENABLED = true;

export interface ResolvedMarkupPreferences {
  readonly inkColorPreset: MarkupInkColorPreset;
  readonly inkColor: string;
  readonly strokeWeight: MarkupStrokeWeight;
  readonly strokeWidths: MarkupStrokeWidths;
  readonly hapticsEnabled: boolean;
  readonly fadeHold: MarkupFadeHoldPreset;
  readonly fadeHoldMs: number;
}

export function isMarkupInkColorPreset(value: unknown): value is MarkupInkColorPreset {
  return MARKUP_INK_COLOR_PRESETS.some((preset) => preset === value);
}

export function isMarkupStrokeWeight(value: unknown): value is MarkupStrokeWeight {
  return MARKUP_STROKE_WEIGHTS.some((weight) => weight === value);
}

export function isMarkupFadeHoldPreset(value: unknown): value is MarkupFadeHoldPreset {
  return MARKUP_FADE_HOLD_PRESETS.some((preset) => preset === value);
}

export function resolveMarkupInkColor(
  preset: MarkupInkColorPreset,
  themePrimaryColor?: string | null,
): string {
  return preset === "theme"
    ? themePrimaryColor?.trim() || MARKUP_INK_COLOR_HEX[DEFAULT_MARKUP_INK_COLOR]
    : MARKUP_INK_COLOR_HEX[preset];
}

function linearChannel(channel: number) {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function resolveMarkupBadgeForeground(backgroundColor: string): "#FFFFFF" | "#0B0C10" {
  const color = backgroundColor.trim();
  const hex = /^#([\da-f]{3}|[\da-f]{6}(?:[\da-f]{2})?)$/i.exec(color)?.[1];
  let channels: number[];
  if (hex) {
    const full = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
    channels = [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16));
  } else {
    const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+[\d.]+)?\s*\)$/i.exec(
      color,
    );
    if (!rgb) return "#FFFFFF";
    channels = rgb.slice(1, 4).map(Number);
  }
  const [r, g, b] = channels.map(linearChannel);
  const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  // Compare WCAG contrast against white (#FFFFFF, L=1) and dark badge text (#0B0C10, L≈0.003).
  const contrastWithWhite = 1.05 / (luminance + 0.05);
  const contrastWithDark = (luminance + 0.05) / 0.05297;
  return contrastWithDark > contrastWithWhite * 1.05 ? "#0B0C10" : "#FFFFFF";
}

export function resolveMarkupPreferences(
  stored?: Pick<
    Preferences,
    "markupInkColor" | "markupStrokeWeight" | "markupHapticsEnabled" | "markupFadeHold"
  > | null,
  themePrimaryColor?: string | null,
): ResolvedMarkupPreferences {
  const inkColorPreset = stored?.markupInkColor ?? DEFAULT_MARKUP_INK_COLOR;
  const strokeWeight = stored?.markupStrokeWeight ?? DEFAULT_MARKUP_STROKE_WEIGHT;
  const fadeHold = stored?.markupFadeHold ?? DEFAULT_MARKUP_FADE_HOLD;
  return {
    inkColorPreset,
    inkColor: resolveMarkupInkColor(inkColorPreset, themePrimaryColor),
    strokeWeight,
    strokeWidths: MARKUP_STROKE_WEIGHT_WIDTHS[strokeWeight],
    hapticsEnabled: stored?.markupHapticsEnabled !== false,
    fadeHold,
    fadeHoldMs: MARKUP_FADE_HOLD_MS[fadeHold],
  };
}
