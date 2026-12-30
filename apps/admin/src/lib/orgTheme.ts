import type { CabriCodeOrgThemesState } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeThemeDefinition } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { useOrgFilter } from "./admin";
import { orgsQuery, orgThemesQuery } from "./queries";
import {
  BUILT_IN_THEMES,
  getStandardThemeColors,
  getThemeColorsForMode,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "./sharedThemes";
import { type OrgColors, setOrgColors } from "./theme";

export const APPEARANCES = ["light", "dark"] as const satisfies ReadonlyArray<ThemeAppearance>;

/** By appearance. One that a theme does not have is left out. */
export type ColorsByAppearance = Readonly<Partial<Record<ThemeAppearance, ThemeColors>>>;

/** The cloud fills in every color role before it saves a theme. */
export const colorsOf = (definition: CabriCodeThemeDefinition): ColorsByAppearance => ({
  ...(definition.variants as ColorsByAppearance | undefined),
  [definition.appearance]: definition.colors as ThemeColors,
});

const builtInColors = (theme: ThemeDefinition | undefined): ColorsByAppearance =>
  Object.fromEntries(
    APPEARANCES.flatMap((appearance) => {
      const colors = theme
        ? getThemeColorsForMode(theme, appearance)
        : getStandardThemeColors(appearance);
      return colors ? [[appearance, colors]] : [];
    }),
  );

export interface ThemeChoice {
  readonly themeId: string;
  readonly label: string;
  readonly colors: ColorsByAppearance;
}

/** Every theme that can be the org's default, its own ones last. */
export const themeChoices = ({
  themes,
  builtInThemes,
}: Pick<CabriCodeOrgThemesState, "themes" | "builtInThemes">): ReadonlyArray<ThemeChoice> => [
  ...builtInThemes.map(({ themeId, label }) => ({
    themeId,
    label,
    colors: builtInColors(BUILT_IN_THEMES.find(({ id }) => id === themeId)),
  })),
  ...themes.map(({ themeId, label, definition }) => ({
    themeId,
    label,
    colors: colorsOf(definition),
  })),
];

/** What the org's default theme paints the dashboard with. Null is the dashboard's own colors. */
export const dashboardColors = (state: CabriCodeOrgThemesState | undefined): OrgColors | null => {
  const themeId = state?.defaults.defaultThemeId;
  if (!state || !themeId) return null;
  return themeChoices(state).find((choice) => choice.themeId === themeId)?.colors ?? null;
};

/** Shows the dashboard in the default theme of the org it is scoped to. */
export function useOrgTheming() {
  const [filter] = useOrgFilter();
  const { data: orgs } = useQuery(orgsQuery);
  // Someone who manages a single organization has nothing to choose, as on the Appearance page.
  const orgId = orgs?.find(({ id }) => id === filter || orgs.length === 1)?.id;
  const { data: state } = useQuery({ ...orgThemesQuery(orgId!), enabled: orgId !== undefined });
  useEffect(() => {
    setOrgColors(dashboardColors(orgId === undefined ? undefined : state));
    return () => setOrgColors(null);
  }, [orgId, state]);
}
