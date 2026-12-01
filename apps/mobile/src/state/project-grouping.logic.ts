import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";

import type { Preferences } from "../persistence/mobile-preferences";

export const DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
  sidebarProjectGroupingOverrides: {},
};

function legacyProjectGroupingMode(preferences: Preferences): SidebarProjectGroupingMode {
  if (preferences.projectGroupingEnabled === undefined)
    return DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE;
  return preferences.projectGroupingEnabled ? "repository" : "separate";
}

export function resolveMobileProjectGroupingSettings(
  preferences: Preferences,
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode:
      preferences.projectGroupingMode ?? legacyProjectGroupingMode(preferences),
    sidebarProjectGroupingOverrides: {},
  };
}

/** Dual-write the legacy boolean for one release so OTA rollback preserves grouping choice. */
export function mobileProjectGroupingModePatch(
  mode: SidebarProjectGroupingMode,
): Partial<Preferences> {
  return {
    projectGroupingMode: mode,
    projectGroupingEnabled: mode !== "separate",
  };
}
