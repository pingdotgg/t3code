import {
  DEFAULT_PROJECT_GROUPING_SETTINGS,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";

import type { Preferences } from "../persistence/mobile-preferences";

export function resolveMobileProjectGroupingSettings(
  preferences: Preferences,
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode:
      preferences.projectGroupingMode ??
      (preferences.projectGroupingEnabled === false ? "separate" : "repository"),
    sidebarProjectGroupingOverrides:
      preferences.projectGroupingOverrides ??
      DEFAULT_PROJECT_GROUPING_SETTINGS.sidebarProjectGroupingOverrides,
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
