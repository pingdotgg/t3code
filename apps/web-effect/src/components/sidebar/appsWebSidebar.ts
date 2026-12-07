import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
} from "@t3tools/client-runtime/state/project-grouping";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import { type ScopedProjectRef, SidebarProjectGroupingMode } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText } from "../../lib/storage.ts";
import type { SidebarProject } from "./sidebarLogic.ts";

// apps/web's uiStateStore key, then the older renderer-state keys it still reads.
const APPS_WEB_UI_STATE_KEYS = [
  "t3code:ui-state:v1",
  "t3code:renderer-state:v8",
  "t3code:renderer-state:v7",
  "t3code:renderer-state:v6",
  "t3code:renderer-state:v5",
  "t3code:renderer-state:v4",
  "t3code:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
];

const LEGACY_CWD_PREFIX = "legacy-project-cwd:";
const LEGACY_EXPANSION_DEFAULT_KEY = "legacy-project-expansion-default";

const Strings = Schema.Array(Schema.Unknown);
const PersistedUiState = Schema.fromJsonString(
  Schema.Struct({
    projectExpandedById: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    projectOrder: Schema.optional(Strings),
    collapsedProjectCwds: Schema.optional(Strings),
    expandedProjectCwds: Schema.optional(Strings),
    projectOrderCwds: Schema.optional(Strings),
    sidebarProjectScopeKey: Schema.optional(Schema.NullOr(Schema.String)),
    sidebarProjectScopeKeys: Schema.optional(Strings),
  }),
);
const decodeUiState = Schema.decodeUnknownOption(PersistedUiState);

/** What apps/web's sidebar kept: which folders are open, its project order and filter. */
export const AppsWebSidebarLayout = Schema.Struct({
  /** By apps/web's project preference keys; a project none of whose keys is here is open. */
  projectExpanded: Schema.Record(Schema.String, Schema.Boolean),
  /** apps/web's manual project order, by physical project key. */
  projectOrder: Schema.Array(Schema.String),
  /** The project filter, by apps/web's logical project keys. */
  projectScopeKeys: Schema.Array(Schema.String),
});
export type AppsWebSidebarLayout = typeof AppsWebSidebarLayout.Type;

const legacyCwdKey = (cwd: string) =>
  `${LEGACY_CWD_PREFIX}${normalizeProjectPathForComparison(cwd)}`;

const stringsOf = (values: ReadonlyArray<unknown> | undefined) => [
  ...new Set(
    (values ?? []).filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    ),
  ),
];

/** apps/web's parsePersistedState, for the fields the sidebar reads. */
export const sidebarLayoutFromAppsWeb = (raw: string): AppsWebSidebarLayout | null =>
  Option.match(decodeUiState(raw), {
    onNone: () => null,
    onSome: (parsed) => {
      const projectExpanded: Record<string, boolean> = {};
      if (parsed.projectExpandedById === undefined) {
        for (const cwd of stringsOf(parsed.collapsedProjectCwds)) {
          projectExpanded[legacyCwdKey(cwd)] = false;
        }
        const expanded = stringsOf(parsed.expandedProjectCwds);
        for (const cwd of expanded) projectExpanded[legacyCwdKey(cwd)] = true;
        if (parsed.collapsedProjectCwds === undefined && expanded.length > 0) {
          projectExpanded[LEGACY_EXPANSION_DEFAULT_KEY] = false;
        }
      } else {
        for (const [key, value] of Object.entries(parsed.projectExpandedById)) {
          if (key.length > 0 && typeof value === "boolean") projectExpanded[key] = value;
        }
      }
      return {
        projectExpanded,
        projectOrder:
          parsed.projectOrder === undefined
            ? stringsOf(parsed.projectOrderCwds).map(legacyCwdKey)
            : stringsOf(parsed.projectOrder),
        projectScopeKeys: stringsOf(
          parsed.sidebarProjectScopeKeys ?? [parsed.sidebarProjectScopeKey],
        ),
      };
    },
  });

/** apps/web's sidebar layout as it last saved it, under its current key or an older one. */
export const readAppsWebSidebarLayout = (): AppsWebSidebarLayout | null => {
  for (const key of APPS_WEB_UI_STATE_KEYS) {
    const raw = readStoredText(key);
    if (raw !== null && raw.length > 0) return sidebarLayoutFromAppsWeb(raw);
  }
  return null;
};

/** The fields of a sidebar project row that apps/web's preference keys are made from. */
type LayoutProject = Pick<
  SidebarProject,
  "ref" | "id" | "environmentId" | "workspaceRoot" | "repositoryIdentity"
>;

/**
 * The keys apps/web may have saved a project folder's choices under: its group's logical key
 * (under any grouping mode, since this app's rows don't say which one made them), its checkout's
 * physical key, and the pre-v1 path key (apps/web's sidebarFolderExpansionKeys).
 */
const preferenceKeys = (project: LayoutProject): ReadonlyArray<string> => {
  const fields = {
    environmentId: project.environmentId,
    id: project.id,
    workspaceRoot: project.workspaceRoot,
    repositoryIdentity: project.repositoryIdentity ?? null,
  };
  return [
    ...SidebarProjectGroupingMode.literals.map((mode) =>
      deriveLogicalProjectKeyFromSettings(fields, {
        sidebarProjectGroupingMode: mode,
        sidebarProjectGroupingOverrides: {},
      }),
    ),
    derivePhysicalProjectKey(fields),
    legacyCwdKey(project.workspaceRoot),
  ];
};

/** apps/web's resolveProjectExpanded. */
const expandedIn = (layout: AppsWebSidebarLayout, project: LayoutProject) => {
  for (const key of preferenceKeys(project)) {
    const expanded = layout.projectExpanded[key];
    if (expanded !== undefined) return expanded;
  }
  return layout.projectExpanded[LEGACY_EXPANSION_DEFAULT_KEY] ?? true;
};

/** The project folders apps/web had closed, as this sidebar keeps them. */
export const collapsedFoldersFromAppsWeb = (
  layout: AppsWebSidebarLayout,
  projects: ReadonlyArray<LayoutProject>,
): ReadonlyArray<ScopedProjectRef> =>
  projects.filter((project) => !expandedIn(layout, project)).map((project) => project.ref);

/** apps/web's project filter, as this sidebar keeps it. */
export const projectScopeFromAppsWeb = (
  layout: AppsWebSidebarLayout,
  projects: ReadonlyArray<LayoutProject>,
): ReadonlyArray<ScopedProjectRef> =>
  layout.projectScopeKeys.length === 0
    ? []
    : projects
        .filter((project) =>
          preferenceKeys(project).some((key) => layout.projectScopeKeys.includes(key)),
        )
        .map((project) => project.ref);

/**
 * `projects` in apps/web's manual order (its orderItemsByPreferredIds over getProjectOrderKey);
 * projects it never placed follow, as they came.
 */
export const inAppsWebOrder = <P extends LayoutProject>(
  projects: ReadonlyArray<P>,
  order: ReadonlyArray<string>,
): ReadonlyArray<P> => {
  if (order.length === 0) return projects;
  const rank = (project: P) => {
    const keys = [derivePhysicalProjectKey(project), legacyCwdKey(project.workspaceRoot)];
    const index = order.findIndex((key) => keys.includes(key));
    return index === -1 ? order.length : index;
  };
  return projects
    .map((project, index) => ({ project, index, rank: rank(project) }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ project }) => project);
};
