/**
 * An organization's themes as the mobile apps name them. Their ids end in a version of the theme's
 * content, because both apps keep what they derive from a theme by its id.
 */
import { getStandardThemeColors } from "./themeColors.ts";
import { getThemeColorsForMode } from "./themeFile.ts";
import type { ThemeAppearance, ThemeColors, ThemeDefinition } from "./themePalettes.ts";

export type OrgMobileThemeId = `org:${string}`;

export const isOrgMobileThemeId = (value: unknown): value is OrgMobileThemeId =>
  typeof value === "string" && value.startsWith("org:");

const themes = new Map<OrgMobileThemeId, ThemeDefinition>();

const contentVersion = (theme: ThemeDefinition): string => {
  let hash = 0;
  const content = JSON.stringify([theme.appearance, theme.colors, theme.variants]);
  for (let index = 0; index < content.length; index += 1) {
    hash = (Math.imul(hash, 31) + content.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
};

const withoutVersion = (id: string) => id.split("#")[0]!;

export interface OrgMobileTheme {
  readonly id: OrgMobileThemeId;
  readonly label: string;
}

/** Makes the themes available to `mobileTheme.ts`. Their definitions have ids that start `org:`. */
export const registerOrgMobileThemes = (
  definitions: ReadonlyArray<ThemeDefinition>,
): ReadonlyArray<OrgMobileTheme> =>
  definitions.map((definition) => {
    const id = `${definition.id}#${contentVersion(definition)}` as OrgMobileThemeId;
    themes.set(id, definition);
    return { id, label: definition.label };
  });

/** The version of an org's theme there is now, or null when this org does not have it. */
export const currentOrgMobileThemeId = (
  id: string,
  available: ReadonlyArray<OrgMobileTheme>,
): OrgMobileThemeId | null =>
  available.find((theme) => withoutVersion(theme.id) === withoutVersion(id))?.id ?? null;

/** Stock colors for an appearance the theme does not have. */
export function orgMobileThemeColors(
  id: OrgMobileThemeId,
  appearance: ThemeAppearance,
): ThemeColors {
  const theme = themes.get(id);
  return (theme && getThemeColorsForMode(theme, appearance)) ?? getStandardThemeColors(appearance);
}
