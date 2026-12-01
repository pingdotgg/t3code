import {
  APP_THEME_VARIABLES,
  BUILT_IN_THEMES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";
import * as Schema from "effect/Schema";

import { STANDARD_CONTEXT_CHIP_VARIABLES } from "./standardContextChips.ts";
import { setAppliedThemeSyntax } from "./syntaxTheme.ts";

// Moved to storage.ts; re-exported for existing imports.
export {
  loadStoredPreferences,
  saveStoredPreferences,
  type StoredAppPreferences,
} from "./storage.ts";

export const ThemePaletteId = Schema.Literals([
  "default",
  "t3-chat",
  "grove",
  "ocean",
  "ember",
  "iris",
]);
export type ThemePaletteId = typeof ThemePaletteId.Type;

/** What the user picked: a fixed appearance, or follow the OS (`prefers-color-scheme`). */
export const ThemeMode = Schema.Literals(["system", "dark", "light"]);
export type ThemeMode = typeof ThemeMode.Type;

export interface ThemePaletteOption {
  readonly id: ThemePaletteId;
  readonly label: string;
}

export const THEME_PALETTE_OPTIONS: ReadonlyArray<ThemePaletteOption> = [
  { id: "default", label: "T3 Code" },
  ...BUILT_IN_THEMES.map((theme) => ({
    id: theme.id as ThemePaletteId,
    label: theme.label,
  })),
];

let chipsRequests = 0;

/**
 * Paints a theme the way apps/web's `applyThemePalette` does: its colors go to the
 * `--app-theme-*` variables and `data-theme-id` switches index.css onto them. `themeId: null`
 * is the standard T3 Code theme, which index.css draws by itself, so the variables are cleared.
 */
export function applyT3ThemeColors(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  themeId: string | null = "custom",
  syntax?: ThemeDefinition["syntax"],
): void {
  if (typeof document === "undefined") return;
  setAppliedThemeSyntax(syntax);
  const root = document.documentElement;
  root.classList.toggle("dark", appearance === "dark");
  root.classList.toggle("light", appearance === "light");
  root.style.colorScheme = appearance;
  const chipsRequest = ++chipsRequests;
  if (themeId === null) {
    delete root.dataset.themeId;
    for (const variable of Object.values(APP_THEME_VARIABLES)) root.style.removeProperty(variable);
    // The table sets every chip colour but the message one, which only some themes write.
    root.style.removeProperty("--context-chip-message");
    for (const [variable, value] of Object.entries(STANDARD_CONTEXT_CHIP_VARIABLES[appearance])) {
      root.style.setProperty(variable, value);
    }
    return;
  }
  root.dataset.themeId = themeId;
  for (const [role, variable] of Object.entries(APP_THEME_VARIABLES) as Array<
    [ThemeColorRole, string]
  >) {
    const value = colors[role];
    if (value === undefined) root.style.removeProperty(variable);
    else root.style.setProperty(variable, value);
  }
  // Solving chip colours for a theme needs culori, which loads only for non-standard themes.
  void import("./contextChips.ts").then(({ applyContextChipVariables }) => {
    if (chipsRequest === chipsRequests) applyContextChipVariables(root, colors);
  });
}
