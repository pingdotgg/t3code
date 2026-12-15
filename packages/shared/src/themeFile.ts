import { THEME_CSS_MAX_LENGTH } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

import {
  createVividThemeColors,
  getDefaultThemeColors,
  toCanonicalThemeColor,
} from "./themeColors.ts";
import {
  RESERVED_THEME_IDS,
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
  type ThemeSyntax,
} from "./themePalettes.ts";

/**
 * An error in `resolve`'s language that also carries its marked text, so a client can show it
 * again in whatever language is active when it renders.
 */
export function localizedError(resolve: M, text: string | Msg, options?: ErrorOptions): Error {
  return Object.assign(new Error(resolve(text), options), { i18nMessage: [text] });
}

export const THEME_FILE_VERSION = 1 as const;

const THEME_COLOR_ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
export type ThemeColorOverrides = Readonly<Partial<Record<ThemeColorRole, string>>>;
export type ThemeVariantOverrides = Readonly<Partial<Record<ThemeAppearance, ThemeColorOverrides>>>;
export type ThemeCollection = Readonly<{ id: string; label: string }>;
export type ThemeFile = Readonly<{
  version: typeof THEME_FILE_VERSION;
  id: string;
  name: string;
  appearance: ThemeAppearance;
  colors: ThemeColorOverrides;
  variants?: ThemeVariantOverrides;
  collection?: ThemeCollection;
  managed?: boolean;
  css?: string;
  syntax?: ThemeDefinition["syntax"];
}>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isThemeAppearance(value: unknown): value is ThemeAppearance {
  return value === "light" || value === "dark";
}

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(value);
}

export function isThemeLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48;
}

export function isThemeCss(value: unknown): value is string {
  return typeof value === "string" && value.length <= THEME_CSS_MAX_LENGTH;
}

export function parseThemeCollection(value: unknown): ThemeCollection | undefined {
  return isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-z0-9][a-z0-9.:-]{0,127}$/i.test(value.id) &&
    isThemeLabel(value.label)
    ? { id: value.id, label: value.label.trim() }
    : undefined;
}

export function parseThemeSyntax(value: unknown): ThemeDefinition["syntax"] {
  if (!isRecord(value)) return undefined;
  const syntax: Partial<Record<ThemeAppearance, ThemeSyntax>> = {};
  for (const appearance of ["light", "dark"] as const) {
    const styles = value[appearance];
    if (!isRecord(styles)) continue;
    const parsed: Record<string, ThemeSyntax[string]> = {};
    for (const [tokenType, style] of Object.entries(styles)) {
      if (!isRecord(style)) continue;
      const { font_style, font_weight } = style;
      const parsedStyle: ThemeSyntax[string] = {
        ...(typeof style.color === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(style.color)
          ? { color: style.color }
          : {}),
        ...(font_style === "italic" || font_style === "normal" ? { font_style } : {}),
        ...(font_weight === 700 || font_weight === 400 ? { font_weight } : {}),
      };
      if (Object.keys(parsedStyle).length > 0) parsed[tokenType] = parsedStyle;
    }
    if (Object.keys(parsed).length > 0) syntax[appearance] = parsed;
  }
  return Object.keys(syntax).length > 0 ? syntax : undefined;
}

export function isReservedThemeId(themeId: string): boolean {
  return RESERVED_THEME_IDS.has(themeId);
}

export function getThemeColorsForMode(
  theme: ThemeDefinition,
  mode: ThemeAppearance,
): ThemeColors | null {
  if (mode === theme.appearance) return theme.colors;
  return theme.variants?.[mode] ?? null;
}

export function getThemeModes(theme: ThemeDefinition): ReadonlyArray<ThemeAppearance> {
  return (["light", "dark"] as const).filter((mode) => getThemeColorsForMode(theme, mode) !== null);
}

function normalizeThemeName(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

function themeNameSlug(normalizedName: string): string {
  return normalizedName.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const NON_LATIN_LETTER_OR_NUMBER = /(?![\p{Script=Latin}0-9])[\p{L}\p{N}]/u;

export function themeIdFromName(name: string): string {
  const label = normalizeThemeName(name);
  if (!label) return "custom-theme";
  const slug = themeNameSlug(label);
  if (slug && !NON_LATIN_LETTER_OR_NUMBER.test(label)) return slug.slice(0, 48);

  // The slug drops other scripts, so these names hash to stay apart. The slug's end survives the
  // length cut because numbered copies are told apart by it.
  let hash = 2_166_136_261;
  for (let index = 0; index < label.length; index += 1) {
    hash ^= label.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  const hashed = `theme-${(hash >>> 0).toString(36)}`;
  const tail = slug.slice(hashed.length + 1 - 48).replace(/^-+/, "");
  return tail ? `${hashed}-${tail}` : hashed;
}

/**
 * Mixed-script names used to get their bare slug as id, or `<slug>-vscode` from a VS Code import
 * when the slug is reserved. An import that derives the newer id for a theme installed under
 * that id takes the installed id, so it still updates that theme.
 */
export function withInstalledThemeId(
  theme: ThemeDefinition,
  installed: ReadonlyArray<ThemeDefinition>,
): ThemeDefinition {
  const label = normalizeThemeName(theme.label);
  const slug = themeNameSlug(label).slice(0, 48);
  const earlierId = RESERVED_THEME_IDS.has(slug) ? `${slug}-vscode` : slug;
  if (!earlierId || earlierId === theme.id || theme.id !== themeIdFromName(label)) return theme;
  if (installed.some((existing) => existing.id === theme.id)) return theme;
  const earlier = installed.find(
    (existing) => existing.id === earlierId && normalizeThemeName(existing.label) === label,
  );
  return earlier ? { ...theme, id: earlier.id } : theme;
}

function parseThemeColorOverrides(value: unknown, resolve: M): ThemeColorOverrides {
  if (!isRecord(value)) throw localizedError(resolve, msg("Theme colors must be objects."));

  const overrides: Partial<Record<ThemeColorRole, string>> = {};
  for (const [role, color] of Object.entries(value)) {
    if (!THEME_COLOR_ROLE_SET.has(role)) {
      throw localizedError(resolve, msg`"${{ role }}" is not a supported theme color role.`);
    }
    const normalized = toCanonicalThemeColor(color);
    if (!normalized) {
      throw localizedError(
        resolve,
        msg`The color for "${{ role }}" must be a literal CSS color such as oklch(0.62 0.2 280).`,
      );
    }
    overrides[role as ThemeColorRole] = normalized;
  }
  if (Object.keys(overrides).length === 0) {
    throw localizedError(resolve, msg("Add at least one color role to the theme file."));
  }
  return overrides;
}

function parseThemeSeedColor(name: string, value: unknown, resolve: M): string {
  if (typeof value !== "string" || !toCanonicalThemeColor(value)) {
    throw localizedError(resolve, msg`The theme's "${{ name }}" must be a literal CSS color.`);
  }
  return value;
}

export function parseThemeFile(value: unknown, resolve: M = mSource): ThemeDefinition {
  if (!isRecord(value)) {
    throw localizedError(resolve, msg("Theme files must contain a JSON object."));
  }
  if (value.version !== THEME_FILE_VERSION) {
    throw localizedError(
      resolve,
      msg`This theme file uses an unsupported version. Expected ${{ version: THEME_FILE_VERSION }}.`,
    );
  }

  const name = value.name;
  const appearance = value.appearance;
  const rawColors = value.colors;
  if (!isThemeLabel(name))
    throw localizedError(resolve, msg("Theme files need a name (48 characters or fewer)."));
  if (!isThemeAppearance(appearance)) {
    throw localizedError(resolve, msg('Theme files need an appearance of "light" or "dark".'));
  }
  if (!isRecord(rawColors)) throw localizedError(resolve, msg("Theme files need a colors object."));

  const id = value.id === undefined ? themeIdFromName(name) : value.id;
  if (!isThemeId(id)) {
    throw localizedError(
      resolve,
      msg("Theme ids may only contain lowercase letters, numbers, and hyphens."),
    );
  }
  if (RESERVED_THEME_IDS.has(id)) {
    throw localizedError(resolve, msg`The theme id "${{ id }}" is reserved.`);
  }

  const overrides = parseThemeColorOverrides(rawColors, resolve);
  const collection = parseThemeCollection(value.collection);
  if (value.collection !== undefined && !collection) {
    throw localizedError(resolve, msg("Theme collections need a valid id and label."));
  }

  if (value.css !== undefined && !isThemeCss(value.css)) {
    throw localizedError(
      resolve,
      msg`Theme CSS must be text of ${{ max: THEME_CSS_MAX_LENGTH }} characters or fewer.`,
    );
  }

  const fallback =
    value.canvas !== undefined && value.accent !== undefined
      ? createVividThemeColors(
          appearance,
          parseThemeSeedColor("canvas", value.canvas, resolve),
          parseThemeSeedColor("accent", value.accent, resolve),
        )
      : getDefaultThemeColors(appearance);
  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  if (value.variants !== undefined) {
    if (!isRecord(value.variants))
      throw localizedError(resolve, msg("Theme variants must be an object."));
    for (const [variantAppearance, variantColors] of Object.entries(value.variants)) {
      if (!isThemeAppearance(variantAppearance)) {
        throw localizedError(resolve, msg('Theme variants may only be named "light" or "dark".'));
      }
      if (variantAppearance === appearance) {
        throw localizedError(
          resolve,
          msg`Theme variants must not repeat the base appearance "${{ appearance }}".`,
        );
      }
      const variantFallback = getDefaultThemeColors(variantAppearance);
      variants[variantAppearance] = {
        ...variantFallback,
        ...parseThemeColorOverrides(variantColors, resolve),
      };
    }
  }
  const syntax = parseThemeSyntax(value.syntax);

  return {
    id,
    label: name.trim(),
    appearance,
    colors: { ...fallback, ...overrides },
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(syntax ? { syntax } : {}),
    ...(collection ? { collection } : {}),
    ...(value.managed === true ? { managed: true } : {}),
    ...(value.css ? { css: value.css } : {}),
  };
}

/** A copy of `theme` under `name` and the id it derives. The collection stays behind. */
export function renameTheme(
  theme: ThemeDefinition,
  name: string,
  resolve: M = mSource,
): ThemeDefinition {
  return parseThemeFile(
    {
      version: THEME_FILE_VERSION,
      name,
      appearance: theme.appearance,
      colors: theme.colors,
      ...(theme.variants ? { variants: theme.variants } : {}),
      ...(theme.managed ? { managed: true } : {}),
      ...(theme.css ? { css: theme.css } : {}),
      ...(theme.syntax ? { syntax: theme.syntax } : {}),
    },
    resolve,
  );
}
