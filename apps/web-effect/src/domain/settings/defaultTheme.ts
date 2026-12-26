import type { ServerSettings } from "@t3tools/contracts/settings";

import {
  type CoreAppearanceMode,
  type CoreThemeState,
  type CoreThemeStatePatch,
  findTheme,
  themeModes,
} from "./CoreThemes.ts";

// apps/web's useDefaultTheme: an environment's default theme and mode apply once per time they
// are set, then this device's own choices win. The applied generations live under apps/web's
// keys, so a default already applied (and maybe overridden) in apps/web is not applied again.

export const appliedDefaultThemeKey = (environmentId: string) =>
  `t3code:default-theme-applied:v2:${environmentId}`;
export const appliedDefaultAppearanceKey = (environmentId: string) =>
  `t3code:default-appearance-applied:v1:${environmentId}`;

/** apps/web's defaultThemeGeneration: the set time makes reasserting the same theme apply. */
export const defaultThemeGeneration = (theme: string, setAt: string) =>
  setAt.length > 0 ? `${theme}@${setAt}` : theme;

/** apps/web's defaultThemeToApply. */
export function defaultThemeToApply(input: {
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly appliedGeneration: string | null;
  readonly resolves: boolean;
}): string | null {
  // Empty with a set time means the stock theme was set; with none, no theme was.
  if (input.defaultTheme.length === 0 && input.defaultThemeSetAt.length === 0) return null;
  const generation = defaultThemeGeneration(input.defaultTheme, input.defaultThemeSetAt);
  if (input.appliedGeneration === generation) return null;
  // The setting and the palette it names arrive independently; adoption re-checks later.
  if (!input.resolves) return null;
  return generation;
}

export type DefaultThemeSettings = Pick<
  ServerSettings,
  "defaultTheme" | "defaultThemeSetAt" | "defaultAppearance" | "defaultAppearanceSetAt"
>;

export interface DefaultThemeAdoption {
  /** What to change in the theme library, in order; empty when nothing applies. */
  readonly patch: CoreThemeStatePatch;
  /** The generations to record as applied once the patch is saved. */
  readonly applied: ReadonlyArray<{ readonly key: string; readonly generation: string }>;
}

/**
 * apps/web's adoptDefaults: the mode first, so a newer single-appearance theme can still set its
 * own mode and the stock theme keeps the adopted one.
 */
export function adoptDefaults(
  state: CoreThemeState,
  settings: DefaultThemeSettings,
  environmentId: string,
  appliedGeneration: (key: string) => string | null,
): DefaultThemeAdoption {
  const applied: Array<{ key: string; generation: string }> = [];
  let appearanceMode: CoreAppearanceMode = state.appearanceMode;
  let patch: CoreThemeStatePatch = {};

  const appearanceKey = appliedDefaultAppearanceKey(environmentId);
  const appearance = defaultThemeToApply({
    defaultTheme: settings.defaultAppearance,
    defaultThemeSetAt: settings.defaultAppearanceSetAt,
    appliedGeneration: appliedGeneration(appearanceKey),
    resolves: true,
  });
  if (appearance !== null && settings.defaultAppearance !== "") {
    appearanceMode = settings.defaultAppearance;
    patch = { appearanceMode };
    applied.push({ key: appearanceKey, generation: appearance });
  }

  const themeKey = appliedDefaultThemeKey(environmentId);
  const definition = findTheme(state, settings.defaultTheme);
  const theme = defaultThemeToApply({
    defaultTheme: settings.defaultTheme,
    defaultThemeSetAt: settings.defaultThemeSetAt,
    appliedGeneration: appliedGeneration(themeKey),
    resolves: definition !== null || settings.defaultTheme === "",
  });
  if (theme === null) return { patch, applied };
  // A whole theme replaces the light/dark mix, as apps/web's setTheme.
  const halves = { light: null, dark: null };
  if (definition === null) {
    // The stock theme keeps the client's own light, dark or system mode.
    return {
      patch: { ...patch, appearanceMode, preference: appearanceMode, halves },
      applied: [...applied, { key: themeKey, generation: theme }],
    };
  }
  const modes = themeModes(definition);
  const half = modes.length === 1 ? (modes[0] ?? null) : null;
  // A single-appearance theme sets its own mode unless a mode was set with it or after it.
  const setsOwnMode =
    settings.defaultAppearance === "" ||
    settings.defaultAppearanceSetAt < settings.defaultThemeSetAt;
  return {
    patch: {
      ...patch,
      appearanceMode: half !== null && setsOwnMode ? half : appearanceMode,
      preference: settings.defaultTheme,
      halves,
    },
    applied: [...applied, { key: themeKey, generation: theme }],
  };
}
