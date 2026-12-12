import { DEFAULT_BASE_FONT_SIZE, resolveTextScaleVariables } from "./appearancePreferences";
import {
  resolveFontFamilyVariables,
  type MobileFontId,
  type MobileMonoFontId,
} from "./fontFamilies";
import { BUILT_IN_THEME_IDS, type BuiltInThemeId } from "@t3tools/shared/themePalettes";
import {
  DEFAULT_MOBILE_THEME_ID,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeMode,
} from "./mobileTheme";

export type MobileUniwindThemeName =
  | MobileThemeAppearance
  | `${BuiltInThemeId}-${MobileThemeAppearance}`;

export interface MobileThemeRuntimeState {
  readonly baseFontSize: number;
  readonly fontId: MobileFontId;
  readonly monoFontId: MobileMonoFontId;
  readonly themeAppearance: MobileThemeAppearance;
  readonly themeMode: MobileThemeMode;
}

export type MobileThemeRuntimeOperation =
  | {
      readonly kind: "update-text-variables";
      readonly themeName: "light" | "dark" | MobileUniwindThemeName;
      readonly variables: Readonly<Record<string, string | number>>;
    }
  | {
      readonly kind: "set-appearance-mode";
      readonly appearance: MobileThemeAppearance;
      readonly themeMode: MobileThemeMode;
    };

const UNIWIND_THEME_NAMES: ReadonlyArray<"light" | "dark" | MobileUniwindThemeName> = [
  "light",
  "dark",
  ...BUILT_IN_THEME_IDS.flatMap((themeId) => [
    `${themeId}-light` as const,
    `${themeId}-dark` as const,
  ]),
];

export function getMobileUniwindThemeName(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
): MobileUniwindThemeName {
  return themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you"
    ? appearance
    : `${themeId}-${appearance}`;
}

/** What global.css and a fresh native appearance start with, before anything is applied. */
const LAUNCH_RUNTIME_STATE: Omit<MobileThemeRuntimeState, "themeAppearance"> = {
  baseFontSize: DEFAULT_BASE_FONT_SIZE,
  fontId: "dm-sans",
  monoFontId: "system",
  themeMode: "system",
};

export function createMobileThemeRuntimeOperations(
  applied: MobileThemeRuntimeState | null,
  next: MobileThemeRuntimeState,
): ReadonlyArray<MobileThemeRuntimeOperation> {
  const operations: MobileThemeRuntimeOperation[] = [];
  const previous = applied ?? LAUNCH_RUNTIME_STATE;

  if (
    previous.baseFontSize !== next.baseFontSize ||
    previous.fontId !== next.fontId ||
    previous.monoFontId !== next.monoFontId
  ) {
    const variables = {
      ...resolveTextScaleVariables(next.baseFontSize),
      ...resolveFontFamilyVariables(next.fontId, next.monoFontId),
    };
    for (const themeName of UNIWIND_THEME_NAMES) {
      operations.push({ kind: "update-text-variables", themeName, variables });
    }
  }

  if (previous.themeMode !== next.themeMode) {
    operations.push({
      kind: "set-appearance-mode",
      appearance: next.themeAppearance,
      themeMode: next.themeMode,
    });
  }

  return operations;
}
