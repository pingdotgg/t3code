import {
  canonicalizeThemeDefinition,
  createVividThemeColors,
  getStandardThemeColors,
  isThemeColor,
  themeColorToHex,
  updateThemeColorFamily,
} from "@t3tools/shared/themeColors";
import {
  getThemeModes,
  isReservedThemeId,
  parseThemeFile,
  renameTheme,
  THEME_FILE_VERSION,
  themeIdFromName,
  withInstalledThemeId,
} from "@t3tools/shared/themeFile";
import {
  getThemeColorsForAppearance,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";
import {
  humanizeThemeName,
  numberedThemeName,
  parseThemeImport,
  truncateThemeName,
} from "@t3tools/shared/vscodeThemeImport";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { translatableError } from "./errors/translatable.ts";

/** Checked before a file is read: a large one would lock the app while it is parsed. */
export const MAX_THEME_FILE_BYTES = 256 * 1024;

export const THEME_EDITOR_SIMPLE_ROLES: ReadonlyArray<ThemeColorRole> = ["canvas", "accent"];

export type ThemeEditorColorFamily = Readonly<{
  id: string;
  label: string | Msg;
  role: ThemeColorRole;
  roles: ReadonlyArray<ThemeColorRole>;
}>;

export const THEME_EDITOR_ROLE_GROUPS: ReadonlyArray<{
  id: string;
  title: string;
  families: ReadonlyArray<ThemeEditorColorFamily>;
}> = [
  {
    id: "foundation",
    title: msg("Foundation"),
    families: [
      {
        id: "background",
        label: msg("Background"),
        role: "canvas",
        roles: ["canvas", "chrome", "toolbar"],
      },
      { id: "surface", label: msg("Surface"), role: "surface", roles: ["surface"] },
      {
        id: "raised-surface",
        label: msg("Raised surface"),
        role: "surfaceRaised",
        roles: ["surfaceRaised"],
      },
      {
        id: "overlay",
        label: msg("Overlay"),
        role: "surfaceOverlay",
        roles: ["surfaceOverlay"],
      },
      {
        id: "text",
        label: msg("Text"),
        role: "text",
        roles: ["text", "toolbarForeground", "toolbarControlForeground"],
      },
      {
        id: "muted-text",
        label: msg("Muted text"),
        role: "mutedForeground",
        roles: [
          "textMuted",
          "mutedForeground",
          "placeholder",
          "secondaryLabel",
          "iconMuted",
          "sidebarMutedForeground",
        ],
      },
      {
        id: "border",
        label: msg("Border"),
        role: "border",
        roles: ["border", "toolbarBorder", "sidebarBorder"],
      },
      {
        id: "input",
        label: msg({ context: "theme color for text fields" })`Input`,
        role: "input",
        roles: ["input"],
      },
    ],
  },
  {
    id: "brand-content",
    title: msg("Brand & content"),
    families: [
      {
        id: "subtle-surface",
        label: msg("Subtle surface"),
        role: "secondary",
        roles: ["secondary", "secondaryForeground", "muted", "toolbarControl"],
      },
      {
        id: "highlight-surface",
        label: msg("Highlight surface"),
        role: "accentSurface",
        roles: ["accentSurface", "accentSurfaceForeground", "toolbarControlHover"],
      },
      {
        id: "accent",
        label: msg("Accent"),
        role: "accent",
        roles: [
          "accent",
          "accentForeground",
          "focus",
          "update",
          "updateForeground",
          "updateSurface",
          "terminalCursor",
        ],
      },
      {
        id: "action",
        label: msg("Action"),
        role: "messageAction",
        roles: ["messageAction", "messageActionForeground", "messageActionHover"],
      },
      {
        id: "message-surface",
        label: msg("Message surface"),
        role: "messageSurface",
        roles: ["messageSurface", "messageForeground"],
      },
      {
        id: "code-surface",
        label: msg("Code surface"),
        role: "codeBackground",
        roles: ["codeBackground", "codeForeground"],
      },
    ],
  },
  {
    id: "search",
    title: msg("Search"),
    families: [
      {
        id: "search-matches",
        label: msg("Search matches"),
        role: "searchMatchBackground",
        roles: ["searchMatchBackground", "searchMatchForeground"],
      },
      {
        id: "current-match",
        label: msg("Current match"),
        role: "searchMatchActiveBackground",
        roles: ["searchMatchActiveBackground", "searchMatchActiveForeground"],
      },
    ],
  },
  {
    id: "context",
    title: msg("Context"),
    families: [
      {
        id: "sidebar-background",
        label: msg("Sidebar background"),
        role: "sidebar",
        roles: ["sidebar", "sidebarForeground"],
      },
      {
        id: "sidebar-controls",
        label: msg("Sidebar controls"),
        role: "sidebarControlSurface",
        roles: ["sidebarControlSurface"],
      },
      {
        id: "sidebar-selection",
        label: msg("Sidebar selection"),
        role: "sidebarRowSelected",
        roles: ["sidebarRowHover", "sidebarRowActive", "sidebarRowSelected"],
      },
      {
        id: "terminal-background",
        label: msg("Terminal background"),
        role: "terminalBackground",
        roles: [
          "terminalBackground",
          "terminalForeground",
          "terminalSelection",
          "terminalScrollbar",
          "terminalScrollbarHover",
        ],
      },
    ],
  },
  {
    id: "status",
    title: msg("Status"),
    families: [
      {
        id: "error",
        label: msg("Error"),
        role: "error",
        roles: ["error", "errorForeground", "errorSurface"],
      },
      {
        id: "warning",
        label: msg("Warning"),
        role: "warning",
        roles: ["warning", "warningForeground", "warningSurface"],
      },
    ],
  },
];

const THEME_EDITOR_COLOR_FAMILIES = THEME_EDITOR_ROLE_GROUPS.flatMap((group) => group.families);
export const THEME_EDITOR_COLOR_FAMILY_BY_ROLE = new Map(
  THEME_EDITOR_COLOR_FAMILIES.flatMap((family) =>
    family.roles.map((role) => [role, family] as const),
  ),
);

export function isThemeEditorColor(value: string): boolean {
  return isThemeColor(value.trim());
}

export function hasValidSimpleEditorColors(colors: ThemeColors): boolean {
  return isThemeEditorColor(colors.canvas) && isThemeEditorColor(colors.accent);
}

export function getManagedEditorColors(
  appearance: ThemeAppearance,
  colors: ThemeColors,
): ThemeColors {
  const defaults = getStandardThemeColors(appearance);
  return createVividThemeColors(
    appearance,
    isThemeEditorColor(colors.canvas) ? colors.canvas : defaults.canvas,
    isThemeEditorColor(colors.accent) ? colors.accent : defaults.accent,
  );
}

const comparableName = (name: string) => name.trim().normalize("NFC").toLowerCase();

/** A copy of a theme that is already installed, under a name and id no installed theme has. */
export function copyOfInstalledTheme(
  theme: ThemeDefinition,
  installed: ReadonlyArray<ThemeDefinition>,
  fileName: string | null = null,
): ThemeDefinition {
  // A copy's name can belong to a theme installed under the id that name used to derive.
  const isFree = (copy: ThemeDefinition) => {
    const { id } = withInstalledThemeId(copy, installed);
    const name = comparableName(copy.label);
    return !installed.some(
      (existing) => existing.id === id || comparableName(existing.label) === name,
    );
  };
  // renameTheme leaves the collection behind: updating a collection replaces every theme in it.
  const name =
    fileName === null
      ? ""
      : truncateThemeName(humanizeThemeName(fileName.replace(/\.[^.]+$/, ""))).trimEnd();
  if (
    name &&
    name.toLowerCase() !== theme.label.toLowerCase() &&
    !isReservedThemeId(themeIdFromName(name))
  ) {
    const candidate = renameTheme(theme, name);
    if (isFree(candidate)) return candidate;
  }
  for (let copy = 1; copy < 100; copy += 1) {
    const candidate = renameTheme(theme, numberedThemeName(theme.label, ` (${copy})`));
    if (isFree(candidate)) return candidate;
  }
  throw translatableError(msg`Too many copies of "${{ label: theme.label }}".`);
}

/**
 * A theme as mobile keeps it. Custom CSS and code colors apply to web and desktop only, and would
 * make the preferences file large.
 */
function mobileTheme(theme: ThemeDefinition): ThemeDefinition {
  const { id, label, appearance, colors, variants, managed } = canonicalizeThemeDefinition(theme);
  return {
    id,
    label,
    appearance,
    colors,
    ...(variants ? { variants } : {}),
    ...(managed ? { managed } : {}),
  };
}

/** Reads a T3 Code or VS Code theme file. `replaces` is set when that theme is already installed. */
export function readMobileThemeImport(
  source: string,
  installed: ReadonlyArray<ThemeDefinition>,
  resolve: M = mSource,
): { readonly theme: ThemeDefinition; readonly replaces: boolean } {
  if (source.length > MAX_THEME_FILE_BYTES) {
    throw translatableError(msg("This file is too large to be a theme."));
  }
  const theme = mobileTheme(withInstalledThemeId(parseThemeImport(source, resolve), installed));
  return { theme, replaces: installed.some((existing) => existing.id === theme.id) };
}

/** `themes` with `theme` in place of the one that has its id, or at the end. */
export function withMobileTheme(
  themes: ReadonlyArray<ThemeDefinition>,
  theme: ThemeDefinition,
): ReadonlyArray<ThemeDefinition> {
  return themes.some((existing) => existing.id === theme.id)
    ? themes.map((existing) => (existing.id === theme.id ? theme : existing))
    : [...themes, theme];
}

/** Mobile paints no search match colors. */
const MOBILE_THEME_ROLE_GROUPS = THEME_EDITOR_ROLE_GROUPS.filter(({ id }) => id !== "search");

export interface ThemeDraft {
  /** The theme it changes; null for a new one. */
  readonly editing: ThemeDefinition | null;
  readonly name: string;
  readonly appearances: ReadonlyArray<ThemeAppearance>;
  /** Off, every color follows the background and the accent. */
  readonly advanced: boolean;
  readonly regenerateGuidedColors: boolean;
  readonly colors: Readonly<Record<ThemeAppearance, ThemeColors>>;
  /** What was typed into a color's field, by {@linkcode themeDraftTextKey}. */
  readonly texts: Readonly<Record<string, string>>;
}

const themeDraftTextKey = (appearance: ThemeAppearance, role: ThemeColorRole) =>
  `${appearance}:${role}`;

export function themeDraft(theme: ThemeDefinition | null): ThemeDraft {
  const colorsOf = (appearance: ThemeAppearance) =>
    (theme && getThemeColorsForAppearance(theme, appearance)) ?? getStandardThemeColors(appearance);
  const advanced = theme !== null && theme.managed !== true;
  return {
    editing: theme,
    name: theme?.label ?? "",
    appearances: theme === null ? ["light", "dark"] : getThemeModes(theme),
    // Imported and hand-tuned colors would be lost to the two-color form.
    advanced,
    regenerateGuidedColors: advanced,
    colors: { light: colorsOf("light"), dark: colorsOf("dark") },
    texts: {},
  };
}

export interface ThemeDraftField {
  readonly role: ThemeColorRole;
  readonly label: string | Msg;
  readonly value: string;
  /** The color the field stands for now, for its swatch. */
  readonly color: string;
  readonly invalid: boolean;
}

export function themeDraftSections(
  draft: ThemeDraft,
  appearance: ThemeAppearance,
): ReadonlyArray<{
  readonly id: string;
  readonly title: string | null;
  readonly fields: ReadonlyArray<ThemeDraftField>;
}> {
  const field = ({ role, label }: Pick<ThemeEditorColorFamily, "role" | "label">) => {
    const color = themeColorToHex(draft.colors[appearance][role]) ?? draft.colors[appearance][role];
    const typed = draft.texts[themeDraftTextKey(appearance, role)];
    return {
      role,
      label,
      value: typed ?? color,
      color,
      invalid: typed !== undefined && !isThemeEditorColor(typed),
    };
  };
  if (draft.advanced) {
    return MOBILE_THEME_ROLE_GROUPS.map(({ id, title, families }) => ({
      id,
      title,
      fields: families.map(field),
    }));
  }
  return [
    {
      id: "guided",
      title: null,
      fields: THEME_EDITOR_SIMPLE_ROLES.flatMap((role) => {
        const family = THEME_EDITOR_COLOR_FAMILY_BY_ROLE.get(role);
        return family ? [field(family)] : [];
      }),
    },
  ];
}

export function setThemeDraftColor(
  draft: ThemeDraft,
  appearance: ThemeAppearance,
  role: ThemeColorRole,
  text: string,
): ThemeDraft {
  const texts = { ...draft.texts, [themeDraftTextKey(appearance, role)]: text };
  if (!isThemeEditorColor(text)) return { ...draft, texts };
  const current = draft.colors[appearance];
  return {
    ...draft,
    texts,
    regenerateGuidedColors: draft.advanced,
    colors: {
      ...draft.colors,
      [appearance]: draft.advanced
        ? updateThemeColorFamily(appearance, current, role, text.trim())
        : getManagedEditorColors(appearance, { ...current, [role]: text.trim() }),
    },
  };
}

/** Only imported or hand-edited palettes need conversion when returning to guided colors. */
export function setThemeDraftAdvanced(draft: ThemeDraft, advanced: boolean): ThemeDraft {
  if (advanced === draft.advanced) return draft;
  if (advanced || !draft.regenerateGuidedColors) return { ...draft, advanced, texts: {} };
  const colors = { ...draft.colors };
  for (const appearance of draft.appearances) {
    colors[appearance] = getManagedEditorColors(appearance, draft.colors[appearance]);
  }
  return { ...draft, advanced, regenerateGuidedColors: false, texts: {}, colors };
}

/** What keeps the draft from being saved, with the appearance to show when a color is the cause. */
export function themeDraftProblem(
  draft: ThemeDraft,
  installed: ReadonlyArray<ThemeDefinition>,
): { readonly appearance: ThemeAppearance | null; readonly message: string | Msg } | null {
  const name = comparableName(draft.name);
  if (name === "") return { appearance: null, message: msg("Name your theme first.") };
  if (draft.name.trim().length > 48) {
    return { appearance: null, message: msg("Use 48 characters or fewer.") };
  }
  const id = draft.editing?.id ?? themeIdFromName(draft.name);
  const taken =
    (draft.editing === null && isReservedThemeId(id)) ||
    installed.some(
      (theme) =>
        theme.id !== draft.editing?.id && (theme.id === id || comparableName(theme.label) === name),
    );
  if (taken) return { appearance: null, message: msg("Another theme has this name.") };
  for (const appearance of draft.appearances) {
    const invalid = themeDraftSections(draft, appearance).some(({ fields }) =>
      fields.some((field) => field.invalid),
    );
    if (invalid) {
      return { appearance, message: msg`Enter a color such as ${{ example: "#2563eb" }}.` };
    }
  }
  return null;
}

export function themeFromDraft(draft: ThemeDraft, resolve: M = mSource): ThemeDefinition {
  const appearance = draft.editing?.appearance ?? "light";
  const other = appearance === "light" ? "dark" : "light";
  return mobileTheme(
    parseThemeFile(
      {
        version: THEME_FILE_VERSION,
        ...(draft.editing === null ? {} : { id: draft.editing.id }),
        name: draft.name,
        appearance,
        colors: draft.colors[appearance],
        ...(draft.appearances.includes(other)
          ? { variants: { [other]: draft.colors[other] } }
          : {}),
        ...(draft.advanced ? {} : { managed: true }),
      },
      resolve,
    ),
  );
}
