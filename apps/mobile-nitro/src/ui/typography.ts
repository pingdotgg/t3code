import { useAtomValue } from "@effect/atom-react";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { Platform } from "nitro-ui-core";

import { DEFAULT_BASE_FONT_SIZE, normalizeBaseFontSize } from "../state/preferences.logic.ts";
import { useAppearanceTypography } from "./fonts.ts";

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

const systemFontScaleAtom = Atom.make((get) => {
  if (Platform.OS !== "ios") return 1;
  const native = new T3UIKit();
  get.addFinalizer(() => native.setOnSystemFontScaleChanged(undefined));
  return native.setOnSystemFontScaleChanged((scale) => get.setSelf(scale));
}).pipe(Atom.withLabel("nitro:system-font-scale"));

/** For layout and custom editors. Text and TextInput already apply this scale natively. */
export function useSystemFontScale(): number {
  return useAtomValue(systemFontScaleAtom);
}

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

/**
 * apps/mobile's Tailwind spacing on iOS, where its rem is 14 pt (metro.config.js), so `px-4` is
 * 14 and `min-h-14` 49. Android keeps the 16 pt scale its screens were tuned to.
 */
export function rem(units: number): number {
  return Platform.OS === "ios" ? units * 14 : units * 16;
}
