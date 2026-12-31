import { useAtomValue } from "@effect/atom-react";
import { diffColorOverrides } from "@t3tools/client-runtime/diff-colors";

import { diffColorSchemeAtom } from "../../state/diff-preferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

/** What replaces the theme's red and green in diffs, or null while those are used. */
export function useDiffColorOverrides() {
  const { themeAppearance } = useAppearancePreferences();
  return diffColorOverrides(useAtomValue(diffColorSchemeAtom), themeAppearance);
}
