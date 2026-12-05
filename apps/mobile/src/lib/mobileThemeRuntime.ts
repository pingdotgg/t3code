import { Platform } from "react-native";
import { DEFAULT_BASE_FONT_SIZE, resolveTextScaleVariables } from "./appearancePreferences";
import {
  DEFAULT_MOBILE_FONT_ID,
  DEFAULT_MOBILE_MONO_FONT_ID,
  resolveFontFamilyVariables,
  type MobileFontId,
  type MobileMonoFontId,
} from "./fontFamilies";
import { type BuiltInThemeId } from "@t3tools/shared/themePalettes";
import {
  DEFAULT_MOBILE_THEME_ID,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeMode,
  type MobileThemeVariables,
} from "./mobileTheme";
import {
  diffMobileThemeVariables,
  getMobileThemeBaseVariables,
  getMobileThemeRuntimeVariableOverrides,
} from "./mobileThemeVariables";

export type MobileUniwindThemeName =
  | MobileThemeAppearance
  | `${BuiltInThemeId}-${MobileThemeAppearance}`;

type MobileUniwindThemeSelection = "system" | MobileUniwindThemeName;

export interface MobileThemeRuntimeState {
  readonly baseFontSize: number;
  readonly fontId: MobileFontId;
  readonly monoFontId: MobileMonoFontId;
  readonly themeId: MobileThemeId;
  readonly themeAppearance: MobileThemeAppearance;
  readonly themeMode: MobileThemeMode;
  readonly dynamicThemeVariables?: MobileThemeVariables | null;
}

export type MobileThemeRuntimeOperation =
  | {
      readonly kind: "set-theme";
      readonly theme: MobileUniwindThemeSelection;
    }
  | {
      readonly kind: "update-variables";
      readonly themeName: MobileUniwindThemeName;
      readonly variables: Readonly<Record<string, string | number>>;
    }
  | {
      readonly kind: "set-appearance-mode";
      readonly appearance: MobileThemeAppearance;
      readonly themeMode: MobileThemeMode;
    };

export function getMobileUniwindThemeName(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
): MobileUniwindThemeName {
  return themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you"
    ? appearance
    : `${themeId}-${appearance}`;
}

export function getMobileUniwindThemeSelection(
  state: Pick<MobileThemeRuntimeState, "themeId" | "themeAppearance" | "themeMode">,
): MobileUniwindThemeSelection {
  const themeName = getMobileUniwindThemeName(state.themeId, state.themeAppearance);
  // Uniwind.setTheme("light" | "dark") forces native Appearance.setColorScheme, which would lock
  // out OS light/dark updates; keep Uniwind in adaptive "system" mode whenever the active theme
  // name matches the system appearance.
  if (state.themeMode === "system" && themeName === state.themeAppearance) {
    return "system";
  }
  return themeName;
}

let cachedDefaultTextVariables: Readonly<Record<string, number>> | null = null;
function getDefaultTextVariables(): Readonly<Record<string, number>> {
  cachedDefaultTextVariables ??= resolveTextScaleVariables(DEFAULT_BASE_FONT_SIZE);
  return cachedDefaultTextVariables;
}

let cachedDefaultFontVariables: Readonly<Record<string, string>> | null = null;
function getDefaultFontVariables(): Readonly<Record<string, string>> {
  cachedDefaultFontVariables ??= resolveFontFamilyVariables(
    DEFAULT_MOBILE_FONT_ID,
    DEFAULT_MOBILE_MONO_FONT_ID,
  );
  return cachedDefaultFontVariables;
}

export function resolveActiveThemeVariableOverrides(
  state: MobileThemeRuntimeState,
  platform: string = Platform.OS,
): Readonly<Record<string, string | number>> {
  const colorOverrides = state.dynamicThemeVariables
    ? diffMobileThemeVariables(
        getMobileThemeBaseVariables(state.themeId, state.themeAppearance),
        state.dynamicThemeVariables,
      )
    : getMobileThemeRuntimeVariableOverrides(state.themeId, state.themeAppearance, platform);
  const needsTextOverrides = state.baseFontSize !== DEFAULT_BASE_FONT_SIZE;
  const needsFontOverrides =
    state.fontId !== DEFAULT_MOBILE_FONT_ID || state.monoFontId !== DEFAULT_MOBILE_MONO_FONT_ID;

  if (!needsTextOverrides && !needsFontOverrides) {
    return colorOverrides;
  }

  return {
    ...colorOverrides,
    ...(needsTextOverrides ? resolveTextScaleVariables(state.baseFontSize) : null),
    ...(needsFontOverrides ? resolveFontFamilyVariables(state.fontId, state.monoFontId) : null),
  };
}

function defaultCssVariableValue(
  name: string,
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
): string | number | undefined {
  if (name.startsWith("--color-")) {
    return getMobileThemeBaseVariables(themeId, appearance)[name as keyof MobileThemeVariables];
  }
  if (name.startsWith("--text-")) {
    return getDefaultTextVariables()[name];
  }
  if (name.startsWith("--font-")) {
    return getDefaultFontVariables()[name];
  }
  return undefined;
}

export function createMobileThemeRuntimeOperations(
  previous: MobileThemeRuntimeState | null,
  next: MobileThemeRuntimeState,
  appliedVariablesByTheme?: ReadonlyMap<
    MobileUniwindThemeName,
    Readonly<Record<string, string | number>>
  >,
  platform: string = Platform.OS,
): ReadonlyArray<MobileThemeRuntimeOperation> {
  const operations: MobileThemeRuntimeOperation[] = [];
  const nextThemeName = getMobileUniwindThemeName(next.themeId, next.themeAppearance);
  const nextSelection = getMobileUniwindThemeSelection(next);
  const previousSelection = previous ? getMobileUniwindThemeSelection(previous) : null;

  const selectionChanged =
    previous === null ? nextSelection !== "system" : previousSelection !== nextSelection;

  if (selectionChanged) {
    operations.push({ kind: "set-theme", theme: nextSelection });
  }

  // Uniwind.setTheme(<named-theme>) resets Appearance.setColorScheme to system/auto, so
  // re-assert a forced appearance mode after switching to a named theme.
  const needsAppearanceMode =
    previous === null
      ? next.themeMode !== "system"
      : previous.themeMode !== next.themeMode ||
        (selectionChanged && next.themeMode !== "system" && nextThemeName !== next.themeAppearance);

  if (needsAppearanceMode) {
    operations.push({
      kind: "set-appearance-mode",
      appearance: next.themeAppearance,
      themeMode: next.themeMode,
    });
  }

  const desiredOverrides = resolveActiveThemeVariableOverrides(next, platform);
  const previousOverrides =
    appliedVariablesByTheme !== undefined
      ? appliedVariablesByTheme.get(nextThemeName)
      : previous !== null &&
          getMobileUniwindThemeName(previous.themeId, previous.themeAppearance) === nextThemeName
        ? resolveActiveThemeVariableOverrides(previous, platform)
        : undefined;
  const patch: Record<string, string | number> = {};
  let hasPatch = false;

  for (const [name, value] of Object.entries(desiredOverrides)) {
    if (previousOverrides?.[name] !== value) {
      patch[name] = value;
      hasPatch = true;
    }
  }

  if (previousOverrides) {
    for (const name of Object.keys(previousOverrides)) {
      if (!(name in desiredOverrides)) {
        const defaultValue = defaultCssVariableValue(name, next.themeId, next.themeAppearance);
        if (defaultValue !== undefined) {
          patch[name] = defaultValue;
          hasPatch = true;
        }
      }
    }
  }

  if (hasPatch) {
    operations.push({
      kind: "update-variables",
      themeName: nextThemeName,
      variables: patch,
    });
  }

  return operations;
}
