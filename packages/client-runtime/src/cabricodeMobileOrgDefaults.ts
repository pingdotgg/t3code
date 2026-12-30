/** What both mobile apps do with an organization's workspace defaults. */
import type { CabriCodeOrgWorkspaceDefaults } from "@t3tools/contracts/cabricodeCloud";
import {
  currentOrgMobileThemeId,
  isOrgMobileThemeId,
  type OrgMobileTheme,
  registerOrgMobileThemes,
} from "@t3tools/shared/cabricodeMobileOrgTheme";
import {
  DEFAULT_MOBILE_THEME_ID,
  type MobileThemeId,
  type MobileThemeIds,
} from "@t3tools/shared/mobileTheme";
import type { StoredSidebarRowLayout } from "@t3tools/shared/sidebarRowLayout";

import {
  type AppliedOrgDefaults,
  isOrgThemeId,
  lockedOrgThemeId,
  orgDefaultsToApply,
  orgThemeDefinitions,
} from "./cabricodeOrgWorkspaceDefaults.ts";

export interface MobileOrgThemes {
  readonly themes: ReadonlyArray<OrgMobileTheme>;
  /** Null when the person may choose. */
  readonly enforced: { readonly id: MobileThemeId; readonly organization: string } | null;
}

const mobileId = (id: string, themes: ReadonlyArray<OrgMobileTheme>): MobileThemeId => {
  if (id === "") return DEFAULT_MOBILE_THEME_ID;
  // What is not the org's own is a built-in theme, which mobile names as the cloud does.
  return isOrgThemeId(id)
    ? (currentOrgMobileThemeId(id, themes) ?? DEFAULT_MOBILE_THEME_ID)
    : (id as MobileThemeId);
};

export function mobileOrgThemes(defaults: CabriCodeOrgWorkspaceDefaults | null): MobileOrgThemes {
  const themes = registerOrgMobileThemes(orgThemeDefinitions(defaults));
  const locked = lockedOrgThemeId(defaults);
  return {
    themes,
    enforced:
      defaults === null || locked === null
        ? null
        : { id: mobileId(locked, themes), organization: defaults.organizationName },
  };
}

/** The themes on screen: the enforced one, or the chosen ones while the org still has them. */
export function resolveOrgMobileThemeIds(
  chosen: MobileThemeIds,
  { themes, enforced }: MobileOrgThemes,
): MobileThemeIds {
  if (enforced) return { light: enforced.id, dark: enforced.id };
  const resolve = (id: MobileThemeId): MobileThemeId =>
    isOrgMobileThemeId(id) ? (currentOrgMobileThemeId(id, themes) ?? DEFAULT_MOBILE_THEME_ID) : id;
  return { light: resolve(chosen.light), dark: resolve(chosen.dark) };
}

export interface MobileOrgDefaultsPatch {
  readonly themes?: Partial<MobileThemeIds>;
  readonly appearance?: "light" | "dark" | "system";
  readonly threadRowLayout?: StoredSidebarRowLayout;
  readonly applied: AppliedOrgDefaults;
}

/** What to save because the org set it since this app last looked, or null. */
export function mobileOrgDefaultsPatch(
  defaults: CabriCodeOrgWorkspaceDefaults | null,
  chosen: MobileThemeIds,
  applied: AppliedOrgDefaults | undefined,
): MobileOrgDefaultsPatch | null {
  const next = orgDefaultsToApply({
    defaults,
    applied: applied ?? {},
    themeId: [chosen.light, chosen.dark].find(isOrgMobileThemeId) ?? null,
  });
  if (!next) return null;
  const { themes } = mobileOrgThemes(defaults);
  const id = next.theme && mobileId(next.theme.id, themes);
  const own = next.theme?.ownAppearance;
  const appearance = next.appearance ?? own ?? undefined;
  return {
    ...(id && { themes: own ? { [own]: id } : { light: id, dark: id } }),
    ...(appearance && { appearance }),
    ...(next.layout && { threadRowLayout: next.layout.layout }),
    applied: next.applied,
  };
}
