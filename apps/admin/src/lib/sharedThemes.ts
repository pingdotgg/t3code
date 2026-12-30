/**
 * The theme code of `packages/shared`, by path: the dashboard has no dependency on that package,
 * so that this fork's lockfile stays the upstream one. The Dockerfile installs its packages too.
 */
export {
  isReservedOrgThemeId,
  orgThemeCssProblem,
  orgThemeDefinitionOf,
  parseOrgTheme,
  withOrgThemeColor,
} from "../../../../packages/shared/src/cabricodeOrgTheme.ts";
export {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  type StoredSidebarRowLayout,
} from "../../../../packages/shared/src/sidebarRowLayout.ts";
export {
  createVividThemeColors,
  getStandardThemeColors,
  parseThemeColor,
  themeColorToHex,
  themeContrastRatio,
  themeOklchToRgb,
} from "../../../../packages/shared/src/themeColors.ts";
export {
  getThemeColorsForMode,
  themeIdFromName,
} from "../../../../packages/shared/src/themeFile.ts";
export {
  BUILT_IN_THEMES,
  THEME_COLOR_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
} from "../../../../packages/shared/src/themePalettes.ts";
export { parseThemeImport } from "../../../../packages/shared/src/vscodeThemeImport.ts";
