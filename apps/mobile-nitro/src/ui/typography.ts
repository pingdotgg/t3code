import { Platform } from "nitro-ui-core";
import { createContext, useContext } from "react";

import { DEFAULT_BASE_FONT_SIZE, normalizeBaseFontSize } from "../state/preferences.logic.ts";
import { appAtomRegistry } from "../state/registry.ts";
import {
  type AppearanceTypography,
  appearanceTypographyAtom,
  useAppearanceTypography,
} from "./fonts.ts";

/** apps/mobile's MOBILE_TYPOGRAPHY: the text roles at the default 16 pt base size. */
const TEXT_ROLES = {
  micro: 11,
  caption: 12,
  label: 13,
  footnote: 14,
  body: 16,
  headline: 18,
  title: 21,
} as const;

export type TextRole = keyof typeof TEXT_ROLES;

/** A role's size at `baseFontSize`, scaled and rounded like apps/mobile's text variables. */
export function textRoleSize(role: TextRole, baseFontSize: number): number {
  const scale = normalizeBaseFontSize(baseFontSize) / DEFAULT_BASE_FONT_SIZE;
  return Math.max(8, Math.round(TEXT_ROLES[role] * scale));
}

/** Text role sizes for the reader's Appearance text size, as apps/mobile scales its text. */
export function useTextRoles(): (role: TextRole) => number {
  const { appearance } = useAppearanceTypography();
  return (role) => textRoleSize(role, appearance.baseFontSize);
}

/** The Appearance text size over the default; `TextScaleProvider` keeps it current in a root. */
export const TextScaleContext = createContext<number | null>(null);

export const textScale = (typography: AppearanceTypography) =>
  typography.appearance.baseFontSize / DEFAULT_BASE_FONT_SIZE;

/**
 * Scales a size tuned at the default 16 pt base to the reader's Appearance text size. Reads a
 * context, so list rows add no subscription. A root without the provider keeps the scale it
 * first rendered with.
 */
export function useTextScale(): (size: number) => number {
  const scale =
    useContext(TextScaleContext) ?? textScale(appAtomRegistry.get(appearanceTypographyAtom));
  return (size) => Math.round(size * scale);
}

/**
 * apps/mobile's Tailwind spacing on iOS, where its rem is 14 pt (metro.config.js), so `px-4` is
 * 14 and `min-h-14` 49. Android keeps the 16 pt scale its screens were tuned to.
 */
export function rem(units: number): number {
  return Platform.OS === "ios" ? units * 14 : units * 16;
}
