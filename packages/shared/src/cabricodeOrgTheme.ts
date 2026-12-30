/** The themes an organization makes for its members: what the cloud accepts, and the dashboard checks first. */
import {
  type CabriCodeThemeDefinition,
  ORG_THEME_CSS_MAX_BYTES,
  ORG_THEME_LABEL_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";

import {
  themeCssLoadsRemoteFiles,
  themeCssValueFetches,
  themeCssWithoutDeclarations,
} from "./themeCss.ts";
import { getStandardThemeColors, updateThemeColorFamily } from "./themeColors.ts";
import { parseThemeFile, THEME_FILE_VERSION } from "./themeFile.ts";
import {
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
  UNPUBLISHABLE_THEME_IDS,
} from "./themePalettes.ts";

/** What an org can choose as its default besides its own themes. The empty id is the stock theme. */
export const ORG_BUILT_IN_THEME_IDS = ["", "ocean", "grove", "ember", "iris"] as const;
export type OrgBuiltInThemeId = (typeof ORG_BUILT_IN_THEME_IDS)[number];

const RESERVED_IDS: ReadonlySet<string> = new Set([...UNPUBLISHABLE_THEME_IDS, "stock", "default"]);

export const isReservedOrgThemeId = (themeId: string): boolean => RESERVED_IDS.has(themeId);

export const isOrgBuiltInThemeId = (themeId: string): themeId is OrgBuiltInThemeId =>
  (ORG_BUILT_IN_THEME_IDS as ReadonlyArray<string>).includes(themeId);

/** Colors take a few KiB; the rest is CSS, which JSON can write in up to twice its size. */
const DEFINITION_MAX_BYTES = 2 * ORG_THEME_CSS_MAX_BYTES + 64 * 1024;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Why an org's CSS is refused, or null. Stricter than for a person's own theme, because this runs
 * for everyone in the org: an escape outside a string is refused too, since it can spell `url`.
 */
export function orgThemeCssProblem(css: string): string | null {
  if (utf8Length(css) > ORG_THEME_CSS_MAX_BYTES) {
    return `The CSS is larger than ${ORG_THEME_CSS_MAX_BYTES / 1024} KiB.`;
  }
  if (
    themeCssLoadsRemoteFiles(css) ||
    themeCssWithoutDeclarations(css, themeCssValueFetches) !== css
  ) {
    return "The CSS loads files. Remove @import, image-set(), escapes, quotes that are not closed, and url() that is not data: or #id.";
  }
  if (/expression\s*\(|javascript\s*:/i.test(css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ""))) {
    return "The CSS contains a script. Remove expression() and javascript:.";
  }
  return null;
}

/** Changes one color and those that follow it. An org's accent is its brand, so buttons take it too. */
export const withOrgThemeColor = (
  appearance: ThemeAppearance,
  colors: ThemeColors,
  role: ThemeColorRole,
  color: string,
): ThemeColors => {
  const next = updateThemeColorFamily(appearance, colors, role, color);
  return role === "accent"
    ? updateThemeColorFamily(appearance, next, "messageAction", color)
    : next;
};

/** Fills in the other roles as the theme studio does. A theme file would take T3 Chat's colors. */
const withStockColors = (
  appearance: ThemeAppearance,
  colors: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  if (Object.keys(colors).length === 0) return colors;
  let filled = getStandardThemeColors(appearance);
  for (const role of THEME_COLOR_ROLES) {
    const color = colors[role];
    if (color !== undefined) filled = withOrgThemeColor(appearance, filled, role, color);
  }
  return { ...filled, ...colors };
};

/**
 * The theme as it is kept: every role filled in, colors in one notation, and nothing a client would
 * ignore. Throws an `Error` whose message is for whoever made the theme.
 */
export function parseOrgTheme(input: {
  readonly themeId: string;
  readonly label: string;
  readonly definition: CabriCodeThemeDefinition;
}): ThemeDefinition {
  const { appearance, colors, variants, syntax, css } = input.definition;
  if (isReservedOrgThemeId(input.themeId)) {
    throw new Error(`"${input.themeId}" is a built-in theme. Choose another id.`);
  }
  if (input.label.length > ORG_THEME_LABEL_MAX_LENGTH || /\p{Cc}/u.test(input.label)) {
    throw new Error(`Use a name of at most ${ORG_THEME_LABEL_MAX_LENGTH} characters on one line.`);
  }
  const problem = css === undefined ? null : orgThemeCssProblem(css);
  if (problem !== null) throw new Error(problem);
  const theme = parseThemeFile({
    version: THEME_FILE_VERSION,
    // Theme files take shorter ids than orgs may use.
    id: "org-theme",
    name: input.label,
    appearance,
    colors: withStockColors(appearance, colors),
    ...(variants && Object.keys(variants).length > 0
      ? {
          variants: Object.fromEntries(
            Object.entries(variants).map(([other, given]) => [
              other,
              withStockColors(other as ThemeAppearance, given),
            ]),
          ),
        }
      : {}),
    ...(syntax ? { syntax } : {}),
    ...(css ? { css } : {}),
  });
  if (utf8Length(JSON.stringify(theme)) > DEFINITION_MAX_BYTES) {
    throw new Error("The theme is too large. Remove some of its code colors or CSS.");
  }
  return { ...theme, id: input.themeId };
}

/** What goes over the wire: the id and label travel beside it. */
export const orgThemeDefinitionOf = ({
  appearance,
  colors,
  variants,
  syntax,
  css,
}: ThemeDefinition): CabriCodeThemeDefinition => ({
  appearance,
  colors,
  ...(variants ? { variants } : {}),
  ...(syntax ? { syntax } : {}),
  ...(css ? { css } : {}),
});
