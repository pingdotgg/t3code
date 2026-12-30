/** What an organization starts its members with, as each app applies it. */
import type {
  CabriCodeAppearanceMode,
  CabriCodeOrgWorkspaceDefaults,
} from "@t3tools/contracts/cabricodeCloud";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProviderModel } from "@t3tools/contracts/server";
import { isOrgBuiltInThemeId, orgThemeCssProblem } from "@t3tools/shared/cabricodeOrgTheme";
import type { StoredSidebarRowLayout } from "@t3tools/shared/sidebarRowLayout";
import { getStandardThemeColors, toCanonicalThemeColor } from "@t3tools/shared/themeColors";
import { getThemeModes, parseThemeSyntax } from "@t3tools/shared/themeFile";
import {
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";

type Defaults = CabriCodeOrgWorkspaceDefaults;

const ORG_THEME_PREFIX = "org:";

/** Names the org too, so its themes never stand in for a person's own or another org's. */
const orgThemeId = (orgId: string, themeId: string): string =>
  isOrgBuiltInThemeId(themeId) ? themeId : `${ORG_THEME_PREFIX}${orgId}:${themeId}`;

export const isOrgThemeId = (id: string): boolean => id.startsWith(ORG_THEME_PREFIX);

const canonicalColors = (colors: Readonly<Record<string, string>>, appearance: ThemeAppearance) => {
  const result: Record<string, string> = { ...getStandardThemeColors(appearance) };
  for (const role of THEME_COLOR_ROLES) {
    const color = toCanonicalThemeColor(colors[role]);
    if (color) result[role] = color;
  }
  return result as ThemeColors;
};

/**
 * The org's own themes. A newer cloud's color roles are ignored, and CSS is checked again here
 * because the cloud is not this app's only guard.
 */
export function orgThemeDefinitions(defaults: Defaults | null): ReadonlyArray<ThemeDefinition> {
  return (defaults?.themes ?? []).map(({ themeId, label, definition }) => {
    const { appearance, colors, variants, css } = definition;
    const other = appearance === "light" ? "dark" : "light";
    const otherColors = variants?.[other];
    const syntax = parseThemeSyntax(definition.syntax);
    return {
      id: orgThemeId(defaults!.orgId, themeId),
      label,
      appearance,
      colors: canonicalColors(colors, appearance),
      ...(otherColors ? { variants: { [other]: canonicalColors(otherColors, other) } } : {}),
      ...(syntax ? { syntax } : {}),
      ...(css && orgThemeCssProblem(css) === null ? { css } : {}),
    };
  });
}

/** The theme everyone in the org gets, or null when they may choose. Empty is the stock theme. */
export const lockedOrgThemeId = (defaults: Defaults | null): string | null =>
  defaults?.themeLocked && defaults.defaultThemeId !== null
    ? orgThemeId(defaults.orgId, defaults.defaultThemeId)
    : null;

/** Which setting of each kind an app applied last, by org. */
export type AppliedOrgDefaults = Readonly<
  Record<string, Readonly<{ theme?: string; appearance?: string; layout?: string }>>
>;

/** What an app stored of it, which can be anything. */
export const appliedOrgDefaultsOf = (stored: unknown): AppliedOrgDefaults =>
  typeof stored === "object" && stored !== null && !Array.isArray(stored)
    ? (stored as AppliedOrgDefaults)
    : {};

const orgThemeGeneration = (orgId: string, themeId: string, setAt: string): string =>
  `org:${orgId}:${themeId}@${setAt}`;

export interface OrgDefaultsToApply {
  /** `ownAppearance` is set when the theme has one, and the org chose no mode with it or later. */
  readonly theme?: { readonly id: string; readonly ownAppearance: ThemeAppearance | null };
  readonly appearance?: CabriCodeAppearanceMode;
  readonly layout?: { readonly layout: StoredSidebarRowLayout; readonly setAt: string };
  /** Keep it once everything above is saved. */
  readonly applied: AppliedOrgDefaults;
}

/**
 * What the org set since this app last looked, or null. Each setting applies once, so what a person
 * chooses afterwards stays. A locked theme is enforced instead, and leaves their own choice alone.
 */
export function orgDefaultsToApply(input: {
  readonly defaults: Defaults | null;
  readonly applied: AppliedOrgDefaults;
  /** The chosen theme, which is nobody's choice here when it is another org's. */
  readonly themeId: string | null;
}): OrgDefaultsToApply | null {
  const { defaults } = input;
  if (defaults === null) return null;
  const { orgId } = defaults;
  const before = input.applied[orgId] ?? {};
  const next: { theme?: string; appearance?: string; layout?: string } = { ...before };
  const result: { -readonly [Key in keyof OrgDefaultsToApply]: OrgDefaultsToApply[Key] } = {
    applied: input.applied,
  };

  const { defaultAppearance, defaultAppearanceSetAt } = defaults;
  if (defaultAppearance !== null && defaultAppearanceSetAt !== null) {
    const generation = `${defaultAppearance}@${defaultAppearanceSetAt}`;
    if (before.appearance !== generation) {
      next.appearance = generation;
      result.appearance = defaultAppearance;
    }
  }

  const { defaultThemeId, defaultThemeSetAt } = defaults;
  if (defaultThemeId !== null && defaultThemeSetAt !== null && !defaults.themeLocked) {
    const generation = orgThemeGeneration(orgId, defaultThemeId, defaultThemeSetAt);
    const foreign =
      input.themeId !== null &&
      isOrgThemeId(input.themeId) &&
      !input.themeId.startsWith(`${ORG_THEME_PREFIX}${orgId}:`);
    if (before.theme !== generation || foreign) {
      const id = orgThemeId(orgId, defaultThemeId);
      const definition = orgThemeDefinitions(defaults).find((theme) => theme.id === id);
      if (definition || isOrgBuiltInThemeId(defaultThemeId)) {
        const modes = definition ? getThemeModes(definition) : [];
        const modeIsNewer =
          defaultAppearance !== null && (defaultAppearanceSetAt ?? "") >= defaultThemeSetAt;
        next.theme = generation;
        result.theme = {
          id,
          ownAppearance: modes.length === 1 && !modeIsNewer ? modes[0]! : null,
        };
      }
    }
  }

  const { defaultSidebarRowLayout, defaultSidebarRowLayoutSetAt } = defaults;
  if (defaultSidebarRowLayout !== null && defaultSidebarRowLayoutSetAt !== null) {
    if (before.layout !== defaultSidebarRowLayoutSetAt) {
      next.layout = defaultSidebarRowLayoutSetAt;
      result.layout = {
        layout: defaultSidebarRowLayout as StoredSidebarRowLayout,
        setAt: defaultSidebarRowLayoutSetAt,
      };
    }
  }

  if (!result.theme && !result.appearance && !result.layout) return null;
  return { ...result, applied: { ...input.applied, [orgId]: next } };
}

// Models

export type OrgModels = Pick<
  Defaults,
  "recommendedModels" | "hiddenModels" | "defaultProvider" | "defaultModel"
>;

export const orgModelsOf = (defaults: Defaults | null): OrgModels | null =>
  defaults && {
    recommendedModels: defaults.recommendedModels,
    hiddenModels: defaults.hiddenModels,
    defaultProvider: defaults.defaultProvider,
    defaultModel: defaults.defaultModel,
  };

interface ModelPreferences {
  readonly hiddenModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
}

/** An identifier is a slug, which can have a slash of its own, or `<provider>/<slug>`. */
const slugsFor = (driver: string, identifiers: ReadonlyArray<string>) =>
  identifiers.flatMap((identifier) =>
    identifier.startsWith(`${driver}/`)
      ? [identifier, identifier.slice(driver.length + 1)]
      : [identifier],
  );

/**
 * A provider's hidden models and order with the org's added, for lists of models to choose from.
 * Never save the result: what the org hides is not the person's own setting.
 */
export function withOrgModelPreferences(
  driver: string,
  own: ModelPreferences,
  org: OrgModels | null,
): ModelPreferences {
  if (!org || org.recommendedModels.length + org.hiddenModels.length === 0) return own;
  return {
    hiddenModels: [...new Set([...own.hiddenModels, ...slugsFor(driver, org.hiddenModels)])],
    modelOrder: [...new Set([...own.modelOrder, ...slugsFor(driver, org.recommendedModels)])],
  };
}

/** The org's default model at the first of the `candidates`, which are the usable instances. */
export function orgDefaultModelSelection(
  candidates: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: string;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isDefault" | "isCustom">>;
  }>,
  org: OrgModels | null,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  if (!org || org.defaultProvider === null) return null;
  const candidate = candidates.find(({ driver }) => driver === org.defaultProvider);
  if (!candidate) return null;
  const wanted = org.defaultModel === null ? [] : slugsFor(candidate.driver, [org.defaultModel]);
  const model =
    candidate.models.find(({ slug }) => wanted.includes(slug)) ??
    candidate.models.find(({ isDefault }) => isDefault === true) ??
    candidate.models[0];
  return model ? { instanceId: candidate.instanceId, model: model.slug } : null;
}

let activeOrgModels: OrgModels | null = null;
/** For the mobile apps, whose lists of models are built without access to their state. */
export const setActiveOrgModels = (org: OrgModels | null): void => {
  activeOrgModels = org;
};
export const getActiveOrgModels = (): OrgModels | null => activeOrgModels;

const curated = new WeakMap<object, { readonly org: OrgModels; readonly config: ServerConfig }>();

/**
 * A server's config as the org's members choose models from it. For lists of models only, never for
 * settings. The same config and org give the same object, so what is cached by config stays cached.
 */
export function withOrgModels<C extends ServerConfig | null | undefined>(
  config: C,
  org: OrgModels | null,
): C {
  // Tests and older servers have a config without settings.
  if (!config?.settings || !org) return config;
  if (
    org.recommendedModels.length + org.hiddenModels.length === 0 &&
    org.defaultProvider === null
  ) {
    return config;
  }
  const known = curated.get(config);
  if (known?.org === org) return known.config as C;
  const usable = config.providers.filter(
    ({ enabled, installed, auth }) => enabled && installed && auth.status !== "unauthenticated",
  );
  const selection = orgDefaultModelSelection(usable, org);
  const providers = selection
    ? config.providers.map((provider) => ({
        ...provider,
        models: provider.models.map((model) => ({
          ...model,
          isDefault: provider.instanceId === selection.instanceId && model.slug === selection.model,
        })),
      }))
    : config.providers;
  const own = config.settings.providerModelPreferences ?? {};
  const result: ServerConfig = {
    ...config,
    providers,
    settings: {
      ...config.settings,
      providerModelPreferences: {
        ...own,
        ...Object.fromEntries(
          config.providers.map(({ instanceId, driver }) => [
            instanceId,
            withOrgModelPreferences(
              driver,
              own[instanceId] ?? { hiddenModels: [], modelOrder: [] },
              org,
            ),
          ]),
        ),
      },
    },
  };
  curated.set(config, { org, config: result });
  return result as C;
}
