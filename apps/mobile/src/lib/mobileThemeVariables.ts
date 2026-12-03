import defaultThemeVariables from "../../generated-uniwind-default-theme-variables.json";
import {
  DEFAULT_MOBILE_THEME_ID,
  flattenThemeColor,
  getMobileThemeVariables,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeAppearance,
  type MobileThemeId,
  type MobileThemeVariables,
} from "./mobileTheme";

const defaults = defaultThemeVariables as Readonly<
  Record<MobileThemeAppearance, MobileThemeVariables>
>;

const CARD_TEXT_ROLES = [
  "--color-foreground-secondary",
  "--color-foreground-muted",
  "--color-placeholder",
  "--color-primary-text",
] as const;

// A selected row in a sidebar sits on the drawer, so it must stay visible there with its labels.
function withVisibleSelection(variables: MobileThemeVariables): MobileThemeVariables {
  const selected = themeColorWithContrast(
    flattenThemeColor(variables["--color-thread-selected"], variables["--color-drawer"]),
    flattenThemeColor(variables["--color-drawer"], variables["--color-screen"]),
    1.2,
  );
  return {
    ...variables,
    "--color-thread-selected": selected,
    "--color-thread-selected-foreground": themeColorWithContrast(
      variables["--color-thread-selected-foreground"],
      selected,
    ),
    "--color-thread-selected-foreground-muted": themeColorWithContrast(
      variables["--color-thread-selected-foreground-muted"],
      selected,
    ),
  };
}

const baseVariablesCache = new Map<string, MobileThemeVariables>();
const runtimeVariablesCache = new Map<string, MobileThemeVariables>();
const runtimeOverridesCache = new Map<string, Readonly<Record<string, string>>>();

export function getMobileThemeBaseVariables(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  const usesDefaultPalette = themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you";
  if (usesDefaultPalette) return defaults[appearance];
  const key = `${themeId}:${appearance}`;
  const cached = baseVariablesCache.get(key);
  if (cached !== undefined) return cached;
  const computed = getMobileThemeVariables(themeId, appearance);
  baseVariablesCache.set(key, computed);
  return computed;
}

export function getMobileThemeRuntimeVariables(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): MobileThemeVariables {
  const key = `${themeId}:${appearance}:${platform}`;
  const cached = runtimeVariablesCache.get(key);
  if (cached !== undefined) return cached;
  const computed = withVisibleSelection(platformThemeVariables(themeId, appearance, platform));
  runtimeVariablesCache.set(key, computed);
  return computed;
}

export function diffMobileThemeVariables(
  base: MobileThemeVariables,
  target: MobileThemeVariables,
): Readonly<Record<string, string>> {
  const diff: Record<string, string> = {};
  for (const [name, value] of Object.entries(target)) {
    if (base[name as keyof MobileThemeVariables] !== value) {
      diff[name] = value;
    }
  }
  return diff;
}

export function getMobileThemeRuntimeVariableOverrides(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): Readonly<Record<string, string>> {
  const key = `${themeId}:${appearance}:${platform}`;
  const cached = runtimeOverridesCache.get(key);
  if (cached !== undefined) return cached;
  const diff = diffMobileThemeVariables(
    getMobileThemeBaseVariables(themeId, appearance),
    getMobileThemeRuntimeVariables(themeId, appearance, platform),
  );
  runtimeOverridesCache.set(key, diff);
  return diff;
}

function platformThemeVariables(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): MobileThemeVariables {
  const usesDefaultPalette = themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you";
  const variables = getMobileThemeBaseVariables(themeId, appearance);
  const frame = themeColorWithAlpha(
    variables[usesDefaultPalette ? "--color-row-hover" : "--color-drawer"],
    1,
  );
  if (platform === "ios" && usesDefaultPalette && appearance === "light") {
    return {
      ...variables,
      "--color-header": frame,
      "--color-header-foreground": variables["--color-drawer-foreground"],
      "--color-drawer": frame,
      "--color-drawer-foreground-muted": variables["--color-foreground-muted"],
    };
  }
  if (platform !== "android") return variables;

  // Android paints the drawer as the page inside a lighter frame, so dark cards lift off both.
  const screen = variables["--color-screen"];
  const groupedCard =
    appearance === "dark"
      ? themeColorWithContrast(
          variables["--color-grouped-card"],
          [screen, flattenThemeColor(frame, screen)],
          1.2,
        )
      : variables["--color-grouped-card"];
  const readableOnCard = (role: (typeof CARD_TEXT_ROLES)[number]) =>
    [role, themeColorWithContrast(variables[role], groupedCard)] as const;
  return {
    ...variables,
    ...Object.fromEntries(CARD_TEXT_ROLES.map(readableOnCard)),
    "--color-header": frame,
    "--color-header-foreground": variables["--color-drawer-foreground"],
    "--color-drawer": screen,
    "--color-grouped-card": groupedCard,
  };
}
