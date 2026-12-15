import {
  BUILT_IN_THEMES,
  RESERVED_THEME_IDS,
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeSyntax,
} from "@t3tools/shared/themePalettes";
import { foldSearchText } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import { m } from "../../i18n/messages.ts";
import type { Marked } from "@t3tools/client-runtime/errors";

import { ThemePaletteId } from "../../lib/theme.ts";

// The theme library apps/web keeps in localStorage (themePalette.ts and useTheme.ts): the chosen
// theme, the appearance mode, light/dark halves and installed custom themes. Both apps read and
// write the same keys, so a choice made in either shows in both.

export const THEME_STORAGE_KEY = "t3code:theme";
export const THEME_APPEARANCE_MODE_STORAGE_KEY = "t3code:theme-appearance-mode";
export const THEME_HALVES_STORAGE_KEY = "t3code:theme-halves:v1";
export const CUSTOM_THEMES_STORAGE_KEY = "t3code:themes:v1";
/** apps/web's copy of the themes the environment last published, for the first paint. */
export const ENVIRONMENT_THEMES_STORAGE_KEY = "t3code:environment-themes:v1";
export const THEME_FILE_VERSION = 1;

export const CoreAppearanceMode = Schema.Literals(["system", "light", "dark"]);
export type CoreAppearanceMode = typeof CoreAppearanceMode.Type;

const ThemeColorRecord = Schema.Record(Schema.String, Schema.String);
const ThemeSyntaxStyles = Schema.Record(
  Schema.String,
  Schema.Struct({
    color: Schema.optionalKey(Schema.String),
    font_style: Schema.optionalKey(Schema.Literals(["italic", "normal"])),
    font_weight: Schema.optionalKey(Schema.Literals([400, 700])),
  }),
);
/** Code colors by Highlights token type for each appearance, as imported VS Code themes carry. */
export const CoreThemeSyntax = Schema.Struct({
  light: Schema.optionalKey(ThemeSyntaxStyles),
  dark: Schema.optionalKey(ThemeSyntaxStyles),
});
export type CoreThemeSyntax = typeof CoreThemeSyntax.Type;

export const CoreThemeDefinition = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  appearance: Schema.Literals(["light", "dark"]),
  colors: ThemeColorRecord,
  variants: Schema.optionalKey(
    Schema.Struct({
      light: Schema.optionalKey(ThemeColorRecord),
      dark: Schema.optionalKey(ThemeColorRecord),
    }),
  ),
  collection: Schema.optionalKey(Schema.Struct({ id: Schema.String, label: Schema.String })),
  css: Schema.optionalKey(Schema.String),
  syntax: Schema.optionalKey(CoreThemeSyntax),
});
export type CoreThemeDefinition = typeof CoreThemeDefinition.Type;

export const CoreThemeHalves = Schema.Struct({
  light: Schema.NullOr(Schema.String),
  dark: Schema.NullOr(Schema.String),
});
export type CoreThemeHalves = typeof CoreThemeHalves.Type;

export const CoreThemeState = Schema.Struct({
  /** "system", "light" or "dark" for the standard T3 Code palette, otherwise a theme id. */
  preference: Schema.String,
  appearanceMode: CoreAppearanceMode,
  halves: CoreThemeHalves,
  customThemes: Schema.Array(CoreThemeDefinition),
  /** Themes the environment publishes; read-only, and installed themes win their ids. */
  environmentThemes: Schema.Array(CoreThemeDefinition),
});
export type CoreThemeState = typeof CoreThemeState.Type;

export const CoreThemeStatePatch = Schema.Struct({
  preference: Schema.optionalKey(Schema.String),
  appearanceMode: Schema.optionalKey(CoreAppearanceMode),
  halves: Schema.optionalKey(CoreThemeHalves),
  customThemes: Schema.optionalKey(Schema.Array(CoreThemeDefinition)),
});
export type CoreThemeStatePatch = typeof CoreThemeStatePatch.Type;

export const DEFAULT_CORE_THEME_STATE: CoreThemeState = {
  preference: "system",
  appearanceMode: "system",
  halves: { light: null, dark: null },
  customThemes: [],
  environmentThemes: [],
};

export const STANDARD_THEME_ID = "t3-code";

// apps/web's LEGACY_THEME_ID_ALIASES: ids older apps/web builds stored for today's built-ins.
const LEGACY_THEME_ID_ALIASES: Readonly<Record<string, string>> = {
  "t3-chat-dark": "t3-chat",
  "t3-grove": "grove",
  "t3-ocean": "ocean",
  "t3-ember": "ember",
  "t3-iris": "iris",
};

/** A stored theme id as today's built-ins name it. */
export const canonicalThemeId = (themeId: string): string =>
  Object.hasOwn(LEGACY_THEME_ID_ALIASES, themeId)
    ? (LEGACY_THEME_ID_ALIASES[themeId] ?? themeId)
    : themeId;

/** The appearance a legacy id stood for: "t3-chat-dark" was T3 Chat in dark mode. */
export const legacyThemeAppearance = (themeId: string): ThemeAppearance | null =>
  themeId === "t3-chat-dark" ? "dark" : null;
const STANDARD_PREFERENCES = new Set(["system", "light", "dark", STANDARD_THEME_ID]);
const ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);

export function standardColors(appearance: ThemeAppearance): ThemeColors {
  return appearance === "dark" ? T3_CODE_DARK_THEME_COLORS : T3_CODE_LIGHT_THEME_COLORS;
}

function fillColors(appearance: ThemeAppearance, colors: Readonly<Record<string, string>>) {
  const filled: Record<ThemeColorRole, string> = { ...standardColors(appearance) };
  for (const [role, value] of Object.entries(colors)) {
    if (ROLE_SET.has(role)) filled[role as ThemeColorRole] = value;
  }
  return filled;
}

/** Built-in and installed themes, as cards and selection see them. */
export function themeDefinitions(state: CoreThemeState): ReadonlyArray<CoreThemeDefinition> {
  return [
    ...BUILT_IN_THEMES.map((theme) => ({
      id: theme.id,
      label: theme.label,
      appearance: theme.appearance,
      colors: theme.colors,
      ...(theme.variants ? { variants: theme.variants } : {}),
      ...(theme.syntax ? { syntax: theme.syntax } : {}),
    })),
    ...state.customThemes,
    ...state.environmentThemes.filter(
      (theme) => !state.customThemes.some((custom) => custom.id === theme.id),
    ),
  ];
}

export function findTheme(
  state: CoreThemeState,
  themeId: string | null,
): CoreThemeDefinition | null {
  if (themeId === null || STANDARD_PREFERENCES.has(themeId)) return null;
  return themeDefinitions(state).find((theme) => theme.id === themeId) ?? null;
}

export function themeModes(theme: CoreThemeDefinition | null): ReadonlyArray<ThemeAppearance> {
  if (theme === null) return ["light", "dark"];
  return (["light", "dark"] as const).filter(
    (mode) => mode === theme.appearance || theme.variants?.[mode] !== undefined,
  );
}

/** A theme's colors for one appearance, or null when it has none for it. */
export function themeColorsFor(
  theme: CoreThemeDefinition | null,
  appearance: ThemeAppearance,
): ThemeColors | null {
  if (theme === null) return standardColors(appearance);
  if (appearance === theme.appearance) return fillColors(appearance, theme.colors);
  const variant = theme.variants?.[appearance];
  return variant ? fillColors(appearance, variant) : null;
}

export interface ResolvedCoreTheme {
  readonly appearance: ThemeAppearance;
  /** Null for the standard T3 Code palette. */
  readonly themeId: string | null;
  readonly colors: ThemeColors;
  /** The App palette that matches, when the theme is built in. */
  readonly paletteId: ThemePaletteId;
  /** The theme's code colors, by appearance. */
  readonly syntax: CoreThemeSyntax | undefined;
}

const isPaletteId = Schema.is(ThemePaletteId);

/** The appearance and colors on screen, as apps/web's resolveThemeAppearance picks them. */
export function resolveCoreTheme(state: CoreThemeState, systemDark: boolean): ResolvedCoreTheme {
  const wanted: ThemeAppearance =
    state.appearanceMode === "system" ? (systemDark ? "dark" : "light") : state.appearanceMode;
  const halfId = state.halves[wanted];
  const preferred = findTheme(state, state.preference);
  const half = halfId === null ? null : findTheme(state, halfId);
  const theme = half && themeColorsFor(half, wanted) ? half : preferred;
  const appearance = themeColorsFor(theme, wanted) ? wanted : (theme?.appearance ?? wanted);
  const colors = themeColorsFor(theme, appearance) ?? standardColors(appearance);
  const themeId = theme?.id ?? null;
  return {
    appearance,
    themeId,
    colors,
    paletteId: themeId === null ? "default" : isPaletteId(themeId) ? themeId : "default",
    syntax: theme?.syntax,
  };
}

const comparableThemeName = (name: string) => name.trim().normalize("NFC").toLowerCase();

/**
 * apps/web's editor merge target: the installed theme a draft named `name` pairs with, by id or
 * by a canonically equal name, so a light and a dark theme of one name are one theme.
 */
export function themeMergeTarget(
  state: CoreThemeState,
  name: string,
  editingId: string | null,
): CoreThemeDefinition | null {
  const comparable = comparableThemeName(name);
  if (comparable === "") return null;
  const id = themeIdFromName(name);
  return (
    state.customThemes.find(
      (theme) =>
        theme.id !== editingId &&
        (theme.id === id || comparableThemeName(theme.label) === comparable),
    ) ?? null
  );
}

function normalizeThemeName(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

function themeNameSlug(normalizedName: string): string {
  return normalizedName.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const NON_LATIN_LETTER_OR_NUMBER = /(?![\p{Script=Latin}0-9])[\p{L}\p{N}]/u;

/** shared themeFile's themeIdFromName, kept here so boot does not load the theme parsers. */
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
 * shared themeFile's withInstalledThemeId: mixed-script names used to get their bare slug as id
 * (or `<slug>-vscode` when reserved), so an import that now derives a newer id takes the id the
 * installed theme of that name has, and still updates it.
 */
export function withInstalledThemeId<T extends { readonly id: string; readonly label: string }>(
  theme: T,
  installed: ReadonlyArray<{ readonly id: string; readonly label: string }>,
): T {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Local copy of themeFile.parseThemeSyntax so boot does not pull themeColors/culori.
function parseThemeSyntax(
  value: unknown,
): Partial<Record<ThemeAppearance, ThemeSyntax>> | undefined {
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

// Hex, rgb(), hsl(), oklch() and friends; the browser rejects anything else when it paints.
const COLOR_PATTERN =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\([^()]{1,120}\))$/i;

function parseColors(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new Error(msg("Theme colors must be objects."));
  const colors: Record<string, string> = {};
  for (const [role, color] of Object.entries(value)) {
    if (!ROLE_SET.has(role)) continue;
    if (typeof color !== "string" || !COLOR_PATTERN.test(color.trim())) {
      throw new Error(
        m(
          msg`The color for "${{ role }}" must be a literal CSS color such as oklch(0.62 0.2 280).`,
        ),
      );
    }
    colors[role] = color.trim();
  }
  return colors;
}

/**
 * Reads a theme file (version 1), as apps/web's parseThemeFile does. A file that only seeds
 * `canvas` and `accent` keeps those two roles over the standard palette.
 */
export function parseThemeFile(value: unknown): CoreThemeDefinition {
  if (!isRecord(value)) throw new Error(msg("Theme files must contain a JSON object."));
  if (value.version !== THEME_FILE_VERSION) {
    throw new Error(
      m(
        msg`This theme file uses an unsupported version. Expected ${{ version: THEME_FILE_VERSION }}.`,
      ),
    );
  }
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length === 0 || name.length > 48) {
    throw new Error(msg("Theme files need a name (48 characters or fewer)."));
  }
  const appearance = value.appearance;
  if (appearance !== "light" && appearance !== "dark") {
    throw new Error(msg('Theme files need an appearance of "light" or "dark".'));
  }
  const id = value.id === undefined ? themeIdFromName(name) : value.id;
  if (typeof id !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(id)) {
    throw new Error(msg("Theme ids may only contain lowercase letters, numbers, and hyphens."));
  }
  if (RESERVED_THEME_IDS.has(id) || STANDARD_PREFERENCES.has(id)) {
    throw new Error(m(msg`The theme id "${{ id }}" is reserved.`));
  }
  const seeds = {
    ...(typeof value.canvas === "string" ? { canvas: value.canvas } : {}),
    ...(typeof value.accent === "string" ? { accent: value.accent } : {}),
  };
  const colors =
    value.colors === undefined
      ? parseColors(seeds)
      : { ...parseColors(seeds), ...parseColors(value.colors) };
  const variants: { light?: Record<string, string>; dark?: Record<string, string> } = {};
  if (value.variants !== undefined) {
    if (!isRecord(value.variants)) throw new Error(msg("Theme variants must be an object."));
    for (const [mode, variantColors] of Object.entries(value.variants)) {
      if (mode !== "light" && mode !== "dark") {
        throw new Error(msg('Theme variants may only be named "light" or "dark".'));
      }
      if (mode === appearance) {
        throw new Error(
          m(msg`Theme variants must not repeat the base appearance "${{ appearance }}".`),
        );
      }
      variants[mode] = parseColors(variantColors);
    }
  }
  const collection =
    isRecord(value.collection) &&
    typeof value.collection.id === "string" &&
    typeof value.collection.label === "string"
      ? { id: value.collection.id, label: value.collection.label.trim() }
      : undefined;
  if (value.css !== undefined && (typeof value.css !== "string" || value.css.length > 20_000)) {
    throw new Error(m(msg`Theme CSS must be text of ${{ max: 20_000 }} characters or fewer.`));
  }
  const syntax = parseThemeSyntax(value.syntax);
  return {
    id,
    label: name,
    appearance,
    colors,
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(collection ? { collection } : {}),
    ...(typeof value.css === "string" && value.css ? { css: value.css } : {}),
    ...(syntax ? { syntax } : {}),
  };
}

export function serializeThemeFile(theme: CoreThemeDefinition): string {
  return `${JSON.stringify(
    {
      version: THEME_FILE_VERSION,
      id: theme.id,
      name: theme.label,
      appearance: theme.appearance,
      colors: theme.colors,
      ...(theme.variants ? { variants: theme.variants } : {}),
      ...(theme.collection ? { collection: theme.collection } : {}),
      ...(theme.css ? { css: theme.css } : {}),
      ...(theme.syntax ? { syntax: theme.syntax } : {}),
    },
    null,
    2,
  )}\n`;
}

/** Stored entries apps/web wrote, kept when they parse as themes this app can draw. */
export function parseStoredThemes(raw: unknown): ReadonlyArray<CoreThemeDefinition> {
  if (!Array.isArray(raw)) return [];
  const themes: CoreThemeDefinition[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    try {
      const theme = parseThemeFile({ ...entry, version: THEME_FILE_VERSION, name: entry.label });
      if (!themes.some((existing) => existing.id === theme.id)) themes.push(theme);
    } catch {
      // An entry apps/web can read but this parser can't stays in storage untouched.
    }
  }
  return themes;
}

/** The roles the theme editor offers; the rest follow the standard palette. */
export const EDITABLE_THEME_ROLES: ReadonlyArray<readonly [ThemeColorRole, Marked]> = [
  ["canvas", msg("Background")],
  ["surface", msg("Surface")],
  ["text", msg("Text")],
  ["textMuted", msg("Muted text")],
  ["border", msg("Border")],
  ["accent", msg("Accent")],
  ["accentForeground", msg({ context: "theme color role" })`Accent text`],
  ["sidebar", msg("Sidebar background")],
  ["sidebarForeground", msg({ context: "theme color role" })`Sidebar text`],
  ["codeBackground", msg("Code surface")],
];

/** apps/web's theme editor "Filter colors": the roles whose name has the text, accents aside. */
export function themeRolesMatching(query: string, resolve: M) {
  const folded = foldSearchText(query.trim());
  return folded === ""
    ? EDITABLE_THEME_ROLES
    : EDITABLE_THEME_ROLES.filter(([, label]) => foldSearchText(resolve(label)).includes(folded));
}
