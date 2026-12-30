/** The active organization's workspace defaults, and the themes on screen because of them. */
import { useAtomValue } from "@effect/atom-react";
import { resolveOrgMobileThemeIds } from "@t3tools/client-runtime/cabricode-mobile-org-defaults";
import { createMobileOrgDefaults } from "@t3tools/client-runtime/state/cabricodeMobileOrgDefaults";
import type { MobileThemeAppearance } from "@t3tools/shared/mobileTheme";
import * as Atom from "effect/reactivity/Atom";

import type { ThemeId } from "./preferences.logic.ts";
import { preferencesAtom, readPreferences, savePreferences } from "./preferences.ts";

export const orgDefaults = createMobileOrgDefaults({
  label: "nitro",
  storedAtom: Atom.make((get) => get(preferencesAtom).orgDefaults).pipe(
    Atom.keepAlive,
    Atom.withLabel("nitro:stored-org-defaults"),
  ),
});

/** Null when the person signs out or changes organization, so nothing of the last one stays. */
export function storeOrgDefaults(stored: string | null): void {
  if (readPreferences().orgDefaults !== stored) void savePreferences({ orgDefaults: stored });
}

const activeThemeIdsAtom = Atom.make((get) => {
  const { lightThemeId, darkThemeId } = get(preferencesAtom);
  return resolveOrgMobileThemeIds(
    { light: lightThemeId, dark: darkThemeId },
    get(orgDefaults.themesAtom),
  );
}).pipe(
  Atom.withEquality(
    (
      left: ReturnType<typeof resolveOrgMobileThemeIds>,
      right: ReturnType<typeof resolveOrgMobileThemeIds>,
    ) => left.light === right.light && left.dark === right.dark,
  ),
  Atom.keepAlive,
  Atom.withLabel("nitro:active-theme-ids"),
);

export const useActiveThemeIds = () => useAtomValue(activeThemeIdsAtom);

export const useActiveThemeId = (appearance: MobileThemeAppearance): ThemeId =>
  useAtomValue(activeThemeIdsAtom, (themeIds) => themeIds[appearance]);
