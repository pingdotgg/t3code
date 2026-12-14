import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { selectGroupDefaultProject } from "@t3tools/client-runtime/state/project-grouping";
import {
  PULL_REQUEST_LIST_PROJECT_LIMIT,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";

import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { readProjects, useProjects } from "~/state/entities";
import type { ProjectEntry, WorkScope } from "./data";
import { isCheckoutOf, isInRepository, listsPullRequestsOf, repositoryKey } from "./repository";
import { findScope, lastScopeSlug, rememberScope, useLastScopeSlug, useScope } from "./store";

/** What the breadcrumb's Product or Project leaves of the app. Null under All, which leaves everything. */
export interface ProjectScope {
  readonly slug: string;
  /** The Project's name, or the Product's when all of it is shown. */
  readonly name: string;
  readonly projects: ReadonlyArray<ProjectEntry>;
  /** Their repositories as T3 Code keys them, without text that names none. */
  readonly keys: ReadonlyArray<string>;
  /** Every T3 Code project of those repositories, in any folder on any computer. */
  readonly checkouts: ReadonlyArray<EnvironmentProject>;
}

const keysOf = (projects: ReadonlyArray<ProjectEntry>) =>
  projects.flatMap((project) => repositoryKey(project.repository) ?? []);

/** The folders that are checkouts of any of these Projects. */
export function checkoutsOf(
  projects: ReadonlyArray<ProjectEntry>,
  folders: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  const keys = keysOf(projects);
  return folders.filter((folder) => keys.some((key) => isCheckoutOf(key, folder)));
}

function scopeOf(
  found: WorkScope | undefined,
  folders: ReadonlyArray<EnvironmentProject>,
): ProjectScope | null {
  if (!found?.product) return null;
  return {
    slug: found.slug,
    name: found.project?.name ?? found.product.name,
    projects: found.projects,
    keys: keysOf(found.projects),
    checkouts: checkoutsOf(found.projects, folders),
  };
}

export function useProjectScope(): ProjectScope | null {
  return scopeOf(useScope(useLastScopeSlug()), useProjects());
}

/** The same scope for code outside React, such as a keyboard shortcut. */
export function readProjectScope(slug = lastScopeSlug()): ProjectScope | null {
  return scopeOf(findScope(slug), readProjects());
}

/** Whether a pull request or issue is in one of the scope's repositories. */
export function repositoryInScope(
  scope: ProjectScope,
  item: { readonly host?: string | undefined; readonly repository: string },
): boolean {
  return scope.keys.some((key) => isInRepository(key, item));
}

/** Whether T3 Code reads the checkout's pull requests from its own repository, and not from upstream. */
export function readsOwnPullRequests(
  scope: ProjectScope,
  folder: Pick<EnvironmentProject, "repositoryIdentity">,
): boolean {
  return scope.keys.some((key) => isCheckoutOf(key, folder) && listsPullRequestsOf(key, folder));
}

/** The checkouts of one Project, whether or not it is the scope. */
export function useCheckouts(project: ProjectEntry): ReadonlyArray<EnvironmentProject> {
  return checkoutsOf([project], useProjects());
}

/** The checkout a new thread starts in: the primary computer's, at the repository's root. */
export function defaultCheckout(
  checkouts: ReadonlyArray<EnvironmentProject>,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentProject | undefined {
  const here = checkouts.filter((checkout) => checkout.environmentId === primaryEnvironmentId);
  return selectGroupDefaultProject(here.length > 0 ? here : checkouts);
}

export function inScope(
  scope: ProjectScope | null,
  ref: { readonly environmentId?: string | undefined; readonly projectId: string },
): boolean {
  return (
    scope === null ||
    scope.checkouts.some(
      (checkout) =>
        checkout.id === ref.projectId &&
        (ref.environmentId === undefined || checkout.environmentId === ref.environmentId),
    )
  );
}

/** The folders a page picks from: every one of them under All, the Project's checkouts under it. */
export function foldersInScope(
  scope: ProjectScope | null,
  folders: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  return scope === null ? folders : scope.checkouts;
}

/** The folders whose pull requests the page reads: under a Project, those that read its own. */
export function pullRequestFolders(
  scope: ProjectScope | null,
  folders: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  return scope === null
    ? folders
    : folders.filter((folder) => !folder.isScratch && readsOwnPullRequests(scope, folder));
}

/** A folder can track other repositories too, and their rows come with it. */
export function entriesInScope<
  Entry extends { readonly host: string; readonly repository: string },
>(scope: ProjectScope | null, entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> {
  return scope === null ? entries : entries.filter((entry) => repositoryInScope(scope, entry));
}

/** Keeps what a page holds (rows, hosts, paging) for one Project from showing under another. */
export function scopedPageKey(scope: ProjectScope | null, key: string): string {
  return scope === null || key === "" ? key : `${key}@${scope.slug}`;
}

/** A query without projects asks for every one of them, so under a Project each names its own. */
export function namingProjects<
  Query extends {
    readonly environmentId: EnvironmentId;
    readonly projectIds?: ReadonlyArray<ProjectId>;
  },
>(queries: ReadonlyArray<Query>, folders: ReadonlyArray<EnvironmentProject>) {
  return queries.map((query) =>
    query.projectIds
      ? query
      : {
          ...query,
          projectIds: folders
            .filter((folder) => folder.environmentId === query.environmentId)
            .slice(0, PULL_REQUEST_LIST_PROJECT_LIMIT)
            .map((folder) => folder.id),
        },
  );
}

/**
 * Whether an issue belongs to the Project: by its repository on a Git host, and by the project it
 * is bound to on a tracker of its own, such as Linear.
 */
export function issueInScope(
  scope: ProjectScope | null,
  issue: {
    readonly environmentId?: string | undefined;
    readonly projectId: string;
    readonly tracker: string;
    readonly host?: string | undefined;
    readonly scope: string;
  },
): boolean {
  if (scope === null) return true;
  return sourceControlClients.definitions.some((definition) => definition.kind === issue.tracker)
    ? repositoryInScope(scope, { host: issue.host, repository: issue.scope })
    : inScope(scope, issue);
}

/** Closes the tabs of a list page's panel that the chosen Project's list doesn't contain. */
function closeOutside(scope: ProjectScope) {
  const store = useRightPanelStore.getState();
  const outside = (surface: RightPanelSurface) =>
    (surface.kind === "pull-request" && !repositoryInScope(scope, surface)) ||
    (surface.kind === "issue" && !issueInScope(scope, surface));
  for (const ref of [PULL_REQUESTS_PANEL_REF, ISSUES_PANEL_REF]) {
    const ids = selectThreadRightPanelState(store.byThreadKey, ref)
      .surfaces.filter(outside)
      .map((surface) => surface.id);
    if (ids.length > 0) store.closeSurfaces(ref, ids);
  }
}

/**
 * Makes a Project, a Product or All the app's scope. Every page works out what it shows from this in
 * render, so nothing is written into T3 Code's own filters, saved views or addresses.
 */
export function chooseScope(slug: string): boolean {
  if (!findScope(slug)) return false;
  rememberScope(slug);
  const scope = readProjectScope();
  if (scope !== null) closeOutside(scope);
  return true;
}
