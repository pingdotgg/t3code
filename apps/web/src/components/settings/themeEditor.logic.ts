import type { ThemeAppearance } from "../../themePalette";

export type ThemeEditorEditedAppearances = Record<ThemeAppearance, boolean>;

export function markThemeAppearancesEdited(
  current: ThemeEditorEditedAppearances,
  appearances: ReadonlyArray<ThemeAppearance>,
): ThemeEditorEditedAppearances {
  const next = { ...current };
  for (const appearance of appearances) next[appearance] = true;
  return next;
}

export function themeEditorAppearanceToActivate(
  savedAppearance: ThemeAppearance,
  activeAppearance: ThemeAppearance | undefined,
): ThemeAppearance {
  return activeAppearance ?? savedAppearance;
}
