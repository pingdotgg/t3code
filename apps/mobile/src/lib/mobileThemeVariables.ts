import defaultThemeVariables from "../../generated-uniwind-default-theme-variables.json";
import {
  iconTileColor,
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

const runtimeVariablesCache = new Map<string, MobileThemeVariables>();

/** Cached, so each theme keeps one object and identity-keyed caches downstream stay warm. */
export function getMobileThemeRuntimeVariables(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): MobileThemeVariables {
  const key = `${themeId}:${appearance}:${platform}`;
  let variables = runtimeVariablesCache.get(key);
  if (!variables) {
    variables = withVisibleSelection(platformThemeVariables(themeId, appearance, platform));
    runtimeVariablesCache.set(key, variables);
  }
  return variables;
}

/**
 * The runtime variables that differ from the theme's generated stylesheet. Uniwind files CSS
 * platform variants outside every theme, so these per-theme platform values cannot be generated.
 */
export function getMobileThemeStylesheetOverrides(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): Partial<MobileThemeVariables> {
  const stylesheet = stylesheetThemeVariables(themeId, appearance);
  return Object.fromEntries(
    Object.entries(getMobileThemeRuntimeVariables(themeId, appearance, platform)).filter(
      ([name, value]) => stylesheet[name as keyof MobileThemeVariables] !== value,
    ),
  );
}

function usesDefaultPalette(themeId: MobileThemeId) {
  return themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you";
}

function stylesheetThemeVariables(themeId: MobileThemeId, appearance: MobileThemeAppearance) {
  return usesDefaultPalette(themeId)
    ? defaults[appearance]
    : getMobileThemeVariables(themeId, appearance);
}

function platformThemeVariables(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  platform: string,
): MobileThemeVariables {
  const variables = stylesheetThemeVariables(themeId, appearance);
  const defaultPalette = usesDefaultPalette(themeId);
  const frame = themeColorWithAlpha(
    variables[defaultPalette ? "--color-row-hover" : "--color-drawer"],
    1,
  );
  if (platform === "ios" && defaultPalette && appearance === "light") {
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
    "--color-icon-tile": iconTileColor(groupedCard, variables["--color-subtle-strong"]),
  };
}
