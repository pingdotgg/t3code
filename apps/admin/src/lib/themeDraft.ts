import type { CabriCodeOrgThemeCreateInput } from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeOrgTheme,
  type CabriCodeThemeDefinition,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";

import { APPEARANCES, colorsOf } from "./orgTheme";
import {
  getStandardThemeColors,
  isReservedOrgThemeId,
  orgThemeDefinitionOf,
  parseOrgTheme,
  parseThemeColor,
  parseThemeImport,
  themeContrastRatio,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
  themeIdFromName,
  themeOklchToRgb,
} from "./sharedThemes";

type Syntax = NonNullable<ThemeDefinition["syntax"]>[ThemeAppearance];
interface Mode {
  readonly colors: ThemeColors;
  readonly syntax?: Syntax;
}

/** A theme being made. It has the appearances in `modes`, at least one. */
export interface ThemeDraft {
  readonly label: string;
  readonly themeId: string;
  readonly modes: Readonly<Partial<Record<ThemeAppearance, Mode>>>;
  readonly css: string;
}

export const NEW_THEME: ThemeDraft = {
  label: "",
  themeId: "",
  modes: {
    light: { colors: getStandardThemeColors("light") },
    dark: { colors: getStandardThemeColors("dark") },
  },
  css: "",
};

const modesOf = (definition: CabriCodeThemeDefinition): ThemeDraft["modes"] =>
  Object.fromEntries(
    Object.entries(colorsOf(definition)).map(([appearance, colors]) => {
      const syntax = definition.syntax?.[appearance as ThemeAppearance];
      return [appearance, { colors, ...(syntax && { syntax }) }];
    }),
  );

export const draftOfTheme = ({ label, themeId, definition }: CabriCodeOrgTheme): ThemeDraft => ({
  label,
  themeId,
  modes: modesOf(definition),
  css: definition.css ?? "",
});

/** An id for a new theme from its name, which the cloud accepts. */
export const suggestThemeId = (label: string): string => {
  if (label.trim() === "") return "";
  const id = themeIdFromName(label);
  return isReservedOrgThemeId(id) ? `${id}-custom` : id;
};

/**
 * Adds a theme file to what was imported before, so that a light and a dark file make one theme.
 * Takes a VS Code color theme or a CabriCode theme file.
 */
export const importTheme = (source: string, before: ThemeDraft | null): ThemeDraft => {
  let theme: ThemeDefinition;
  try {
    theme = parseThemeImport(source);
  } catch (error) {
    throw new CabriCodeValidationError({
      detail: error instanceof Error ? error.message : "That theme file is not valid.",
    });
  }
  const modes = modesOf(orgThemeDefinitionOf(theme));
  return before
    ? { ...before, modes: { ...before.modes, ...modes } }
    : { label: theme.label, themeId: suggestThemeId(theme.label), modes, css: theme.css ?? "" };
};

/** What the cloud is asked to save. Throws the reason it would refuse. */
export const themeInputOf = (draft: ThemeDraft): CabriCodeOrgThemeCreateInput => {
  const [first, second] = APPEARANCES.filter((appearance) => draft.modes[appearance]);
  if (!first)
    throw new CabriCodeValidationError({ detail: "Give the theme light or dark colors." });
  const syntax = Object.fromEntries(
    APPEARANCES.flatMap((appearance) => {
      const value = draft.modes[appearance]?.syntax;
      return value ? [[appearance, value]] : [];
    }),
  );
  const css = draft.css.trim();
  const input = {
    themeId: draft.themeId.trim(),
    label: draft.label.trim(),
    definition: {
      appearance: first,
      colors: draft.modes[first]!.colors,
      ...(second && { variants: { [second]: draft.modes[second]!.colors } }),
      ...(Object.keys(syntax).length > 0 && { syntax }),
      ...(css && { css }),
    },
  };
  try {
    parseOrgTheme(input);
  } catch (error) {
    throw new CabriCodeValidationError({
      detail: error instanceof Error ? error.message : "The theme is not valid.",
    });
  }
  return input;
};

/** Text that is hard to read in these colors, as `<what> on <what>`. */
export const contrastProblems = (colors: ThemeColors): ReadonlyArray<string> =>
  (
    [
      ["Text on background", colors.text, colors.canvas],
      ["Text on cards", colors.text, colors.surface],
      ["Sidebar text", colors.sidebarForeground, colors.sidebar],
      ["Text on accent", colors.accentForeground, colors.accent],
    ] as const
  ).flatMap(([name, text, surface]) => {
    const [first, second] = [parseThemeColor(text), parseThemeColor(surface)];
    if (!first || !second) return [];
    const ratio = themeContrastRatio(themeOklchToRgb(first.color), themeOklchToRgb(second.color));
    return ratio < 4.5 ? [`${name} (${ratio.toFixed(1)}:1)`] : [];
  });
