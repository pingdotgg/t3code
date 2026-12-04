import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import {
  globalConfigIsLiveAtom,
  globalManagedPolicyAtom,
  themeServerSettingsAtom,
} from "../state/server";
import {
  getThemeDefinition,
  policyThemeAtom,
  singleAppearanceOf,
  subscribeToCustomThemes,
} from "../themePalette";
import { getThemeSnapshot, setAppearanceMode, setTheme } from "./useTheme";

const APPLIED_DEFAULT_THEME_STORAGE_PREFIX = "t3code:default-theme-applied:v2:";
const APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX = "t3code:default-appearance-applied:v1:";
const APPLIED_POLICY_THEME_STORAGE_PREFIX = "t3code:policy-theme-applied:v2:";

/** Include set time so reasserting the same theme still applies. */
export function defaultThemeGeneration(theme: string, setAt: string): string {
  return setAt.length > 0 ? `${theme}@${setAt}` : theme;
}

export function defaultThemeToApply(input: {
  readonly environmentId: string | null;
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly appliedGeneration: string | null;
  readonly resolves: boolean;
}): string | null {
  // Empty with a set time means the stock theme was set; with none, no theme was.
  if (input.environmentId === null) return null;
  if (input.defaultTheme.length === 0 && input.defaultThemeSetAt.length === 0) return null;
  const generation = defaultThemeGeneration(input.defaultTheme, input.defaultThemeSetAt);
  if (input.appliedGeneration === generation) return null;
  // The setting and the palette it names arrive independently, so an id that
  // does not resolve yet is not a failure -- adoption re-checks when the
  // published set changes.
  if (!input.resolves) return null;
  return generation;
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
export function themeSetsOwnMode(input: {
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: string;
  readonly defaultAppearanceSetAt: string;
}): boolean {
  // ISO timestamps from one server compare correctly as strings.
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

function readAppliedGeneration(storageKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeAppliedGeneration(storageKey: string, generation: string): boolean {
  try {
    window.localStorage.setItem(storageKey, generation);
    return true;
  } catch {
    return false;
  }
}

function adoptDefaultTheme(): void {
  if (typeof window === "undefined") return;
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) return;
  const settings = appAtomRegistry.get(themeServerSettingsAtom);
  const { defaultTheme, defaultThemeSetAt } = settings;
  const definition = getThemeDefinition(defaultTheme);
  const storageKey = `${APPLIED_DEFAULT_THEME_STORAGE_PREFIX}${environmentId}`;
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme,
    defaultThemeSetAt,
    appliedGeneration: readAppliedGeneration(storageKey),
    resolves: definition !== null || defaultTheme === "",
  });
  if (generation === null) return;
  if (definition === null) {
    // The stock theme keeps the client's own light, dark, or system mode.
    if (setTheme(getThemeSnapshot().appearanceMode)) writeAppliedGeneration(storageKey, generation);
    return;
  }

  // A single-appearance theme needs both preference and appearance writes to take effect.
  if (!setTheme(defaultTheme)) return;
  const half = singleAppearanceOf(definition);
  // Only record adoption after both writes succeed, so an appearance failure remains retryable.
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  writeAppliedGeneration(storageKey, generation);
}

/** Like the theme, the environment's mode applies once per set, then local choices win. */
function adoptDefaultAppearance(): boolean {
  if (typeof window === "undefined") return true;
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  const { defaultAppearance, defaultAppearanceSetAt } =
    appAtomRegistry.get(themeServerSettingsAtom);
  const storageKey = `${APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX}${environmentId}`;
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme: defaultAppearance,
    defaultThemeSetAt: defaultAppearanceSetAt,
    appliedGeneration: readAppliedGeneration(storageKey),
    resolves: true,
  });
  if (generation === null || defaultAppearance === "") return true;
  return setAppearanceMode(defaultAppearance) && writeAppliedGeneration(storageKey, generation);
}

/**
 * An unlocked policy theme is a default: it applies once per organization and theme id, then
 * local choices win. Only a running server's config counts: a cached one can still carry a theme
 * the organization has since removed.
 */
function adoptPolicyTheme(): void {
  if (typeof window === "undefined") return;
  if (!appAtomRegistry.get(globalConfigIsLiveAtom)) return;
  const policyTheme = appAtomRegistry.get(policyThemeAtom);
  const organization = appAtomRegistry.get(globalManagedPolicyAtom)?.organization;
  if (policyTheme === null || policyTheme.locked || organization === undefined) return;
  const storageKey = `${APPLIED_POLICY_THEME_STORAGE_PREFIX}${organization}`;
  const { id } = policyTheme.theme;
  if (readAppliedGeneration(storageKey) === id) return;
  if (!setTheme(id)) return;
  const half = singleAppearanceOf(policyTheme.theme);
  if (half !== null && !setAppearanceMode(half)) return;
  writeAppliedGeneration(storageKey, id);
}

function adoptDefaults(): void {
  // Mode first, so a newer single-appearance theme can still set its own mode
  // and the stock theme keeps the adopted mode rather than the one before it.
  if (!adoptDefaultAppearance()) return;
  adoptDefaultTheme();
  adoptPolicyTheme();
}

/**
 * Applies the theme environment's default theme once per generation. Start it after the
 * environment theme sync so a first-run client adopting the environment's own theme finds it
 * already in the library; it re-checks when published or custom palettes change, so a theme
 * that resolves late still applies.
 */
export function startDefaultThemeAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(localEnvironmentIdAtom, adoptDefaults),
    appAtomRegistry.subscribe(themeServerSettingsAtom, adoptDefaults),
    appAtomRegistry.subscribe(globalManagedPolicyAtom, adoptDefaults),
    appAtomRegistry.subscribe(globalConfigIsLiveAtom, adoptDefaults),
    subscribeToCustomThemes(adoptDefaults),
  ];
  adoptDefaults();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
