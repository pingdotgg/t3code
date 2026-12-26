import type { Marked } from "@t3tools/client-runtime/errors";
import { THEME_COLOR_ROLES, type ThemeColorRole } from "@t3tools/shared/themePalettes";
import { msg, type M } from "gt-i18n";

import { EDITABLE_THEME_ROLES } from "../../domain/settings/CoreThemes.ts";

// apps/web ThemeEditorPanel's color families: the roles one Advanced field sets together. Inspect
// and the usage spotlight read a role through its family, as apps/web's editor does.
type ThemeEditorColorFamily = Readonly<{
  id: string;
  label: Marked;
  role: ThemeColorRole;
  roles: ReadonlyArray<ThemeColorRole>;
}>;

const THEME_EDITOR_ROLE_GROUPS: ReadonlyArray<{
  id: string;
  families: ReadonlyArray<ThemeEditorColorFamily>;
}> = [
  {
    id: "foundation",
    families: [
      {
        id: "background",
        label: msg("Background"),
        role: "canvas",
        roles: ["canvas", "chrome", "toolbar"],
      },
      { id: "surface", label: msg("Surface"), role: "surface", roles: ["surface"] },
      {
        id: "raised-surface",
        label: msg("Raised surface"),
        role: "surfaceRaised",
        roles: ["surfaceRaised"],
      },
      {
        id: "overlay",
        label: msg("Overlay"),
        role: "surfaceOverlay",
        roles: ["surfaceOverlay"],
      },
      {
        id: "text",
        label: msg("Text"),
        role: "text",
        roles: ["text", "toolbarForeground", "toolbarControlForeground"],
      },
      {
        id: "muted-text",
        label: msg("Muted text"),
        role: "mutedForeground",
        roles: [
          "textMuted",
          "mutedForeground",
          "placeholder",
          "secondaryLabel",
          "iconMuted",
          "sidebarMutedForeground",
        ],
      },
      {
        id: "border",
        label: msg("Border"),
        role: "border",
        roles: ["border", "toolbarBorder", "sidebarBorder"],
      },
      {
        id: "input",
        label: msg({ context: "theme color for text fields" })`Input`,
        role: "input",
        roles: ["input"],
      },
    ],
  },
  {
    id: "brand-content",
    families: [
      {
        id: "subtle-surface",
        label: msg("Subtle surface"),
        role: "secondary",
        roles: ["secondary", "secondaryForeground", "muted", "toolbarControl"],
      },
      {
        id: "highlight-surface",
        label: msg("Highlight surface"),
        role: "accentSurface",
        roles: ["accentSurface", "accentSurfaceForeground", "toolbarControlHover"],
      },
      {
        id: "accent",
        label: msg("Accent"),
        role: "accent",
        roles: [
          "accent",
          "accentForeground",
          "focus",
          "update",
          "updateForeground",
          "updateSurface",
          "terminalCursor",
        ],
      },
      {
        id: "action",
        label: msg("Action"),
        role: "messageAction",
        roles: ["messageAction", "messageActionForeground", "messageActionHover"],
      },
      {
        id: "message-surface",
        label: msg("Message surface"),
        role: "messageSurface",
        roles: ["messageSurface", "messageForeground"],
      },
      {
        id: "code-surface",
        label: msg("Code surface"),
        role: "codeBackground",
        roles: ["codeBackground", "codeForeground"],
      },
    ],
  },
  {
    id: "search",
    families: [
      {
        id: "search-matches",
        label: msg("Search matches"),
        role: "searchMatchBackground",
        roles: ["searchMatchBackground", "searchMatchForeground"],
      },
      {
        id: "current-match",
        label: msg("Current match"),
        role: "searchMatchActiveBackground",
        roles: ["searchMatchActiveBackground", "searchMatchActiveForeground"],
      },
    ],
  },
  {
    id: "context",
    families: [
      {
        id: "sidebar-background",
        label: msg("Sidebar background"),
        role: "sidebar",
        roles: ["sidebar", "sidebarForeground"],
      },
      {
        id: "sidebar-controls",
        label: msg("Sidebar controls"),
        role: "sidebarControlSurface",
        roles: ["sidebarControlSurface"],
      },
      {
        id: "sidebar-selection",
        label: msg("Sidebar selection"),
        role: "sidebarRowSelected",
        roles: ["sidebarRowHover", "sidebarRowActive", "sidebarRowSelected"],
      },
      {
        id: "terminal-background",
        label: msg("Terminal background"),
        role: "terminalBackground",
        roles: [
          "terminalBackground",
          "terminalForeground",
          "terminalSelection",
          "terminalScrollbar",
          "terminalScrollbarHover",
        ],
      },
    ],
  },
  {
    id: "status",
    families: [
      {
        id: "error",
        label: msg("Error"),
        role: "error",
        roles: ["error", "errorForeground", "errorSurface"],
      },
      {
        id: "warning",
        label: msg("Warning"),
        role: "warning",
        roles: ["warning", "warningForeground", "warningSurface"],
      },
    ],
  },
];

const FAMILY_BY_ROLE = new Map(
  THEME_EDITOR_ROLE_GROUPS.flatMap((group) => group.families).flatMap((family) =>
    family.roles.map((role) => [role, family] as const),
  ),
);

const THEME_ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
export const isThemeColorRole = (role: string): role is ThemeColorRole => THEME_ROLE_SET.has(role);

const EDITABLE_LABELS = new Map<ThemeColorRole, Marked>(EDITABLE_THEME_ROLES);

/** apps/web getThemeRoleLabel's fallback: the role's name in words. */
const roleWords = (role: string) =>
  role.replace(/([A-Z])/g, " $1").replace(/^./, (character) => character.toUpperCase());

/** apps/web themeEditorRoleLabel: a role by its family, else its own name. */
export function themeEditorRoleLabel(role: ThemeColorRole, resolve: M): string {
  const family = FAMILY_BY_ROLE.get(role);
  const editable = EDITABLE_LABELS.get(role);
  return editable !== undefined
    ? resolve(editable)
    : family !== undefined
      ? resolve(family.label)
      : roleWords(role);
}

/** The editor's row a picked role edits: the role itself, or an editable role of its family. */
export function editableThemeRoleFor(role: ThemeColorRole): ThemeColorRole | null {
  if (EDITABLE_LABELS.has(role)) return role;
  const family = FAMILY_BY_ROLE.get(role);
  return family?.roles.find((member) => EDITABLE_LABELS.has(member)) ?? null;
}

/** The roles a selected color's spotlight shows: its whole family, as apps/web's Advanced mode. */
export function themeRoleUsageRoles(role: ThemeColorRole): ReadonlyArray<ThemeColorRole> {
  return FAMILY_BY_ROLE.get(role)?.roles ?? [role];
}
