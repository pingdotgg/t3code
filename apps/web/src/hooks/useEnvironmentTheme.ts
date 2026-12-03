import { useAtomValue } from "@effect/atom-react";

import { subscribeAtomChanges } from "../rpc/atomRegistry";
import {
  environmentThemeDefinitionsAtom,
  policyThemeAtom,
  storePolicyTheme,
  storePublishedEnvironmentThemes,
  type ThemeDefinition,
} from "../themePalette";
import { refreshTheme } from "./useTheme";

/** Published palettes plus the managed policy's theme, so pickers can choose it again. */
export function useEnvironmentThemeDefinitions(): ReadonlyArray<ThemeDefinition> {
  const environmentThemes = useAtomValue(environmentThemeDefinitionsAtom);
  const policyTheme = useAtomValue(policyThemeAtom);
  return policyTheme === null ||
    environmentThemes.some((theme) => theme.id === policyTheme.theme.id)
    ? environmentThemes
    : [...environmentThemes, policyTheme.theme];
}

export function usePolicyTheme() {
  return useAtomValue(policyThemeAtom);
}

/**
 * The palette is painted from a snapshot taken when the theme last changed, so new colors
 * only land if the active theme is re-applied.
 */
export function startEnvironmentThemeRepaint(): () => void {
  const unsubscribeEnvironment = subscribeAtomChanges(
    environmentThemeDefinitionsAtom,
    (definitions) => {
      storePublishedEnvironmentThemes(definitions);
      refreshTheme({ preservePreview: true });
    },
  );
  const unsubscribePolicy = subscribeAtomChanges(policyThemeAtom, (policyTheme) => {
    storePolicyTheme(policyTheme);
    refreshTheme({ preservePreview: true });
  });
  return () => {
    unsubscribeEnvironment();
    unsubscribePolicy();
  };
}
