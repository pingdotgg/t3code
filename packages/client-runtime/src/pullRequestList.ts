import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListState,
  resolvePullRequestAuthorFilter,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts/pullRequest";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import * as Schema from "effect/Schema";

import { pullRequestFilterProjects } from "./pullRequestProjectFilter.ts";
import {
  normalizePullRequestProjectScopes,
  PullRequestProjectScopes,
  pullRequestProjectScopeIncludes,
  sortedPullRequestProjectScopes,
  togglePullRequestProjectScope,
} from "./pullRequestProjectScopes.ts";
import { combinePullRequestFilters, parsePullRequestQuery } from "./pullRequestQuery.ts";
import { SavedViewIdentity } from "./savedViews.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** Newest update first, parsing each row's time once; an unreadable time sorts as 0. */
export function sortByUpdatedAtDesc<T extends Pick<PullRequestListEntry, "updatedAt">>(
  entries: ReadonlyArray<T>,
): Array<T> {
  return entries
    .map((entry) => ({ entry, updatedAtMs: Date.parse(entry.updatedAt) || 0 }))
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
    .map(({ entry }) => entry);
}

/** A pull request list's saved filters, per environment scope. */
export const PullRequestListControls = Schema.Struct({
  state: PullRequestListState,
  involvement: PullRequestInvolvement,
  filters: PullRequestListFilters,
  projectId: Schema.optional(Schema.String),
  projectEnvironmentId: Schema.optional(Schema.String),
  /** Several projects, each on its own server; replaces `projectId` when set. */
  projectScopes: Schema.optional(PullRequestProjectScopes),
  sort: Schema.Literals(["updated", "created", "oldest"]),
});
export type PullRequestListControls = typeof PullRequestListControls.Type;

type ProjectControls = Pick<
  PullRequestListControls,
  "projectId" | "projectEnvironmentId" | "projectScopes"
>;

/** The projects a picker shows as checked: the scopes, else the legacy single project. */
function pullRequestControlsSelectedScopes(controls: ProjectControls): PullRequestProjectScopes {
  if (controls.projectScopes?.length) return controls.projectScopes;
  return controls.projectId && controls.projectEnvironmentId
    ? [
        {
          environmentId: EnvironmentId.make(controls.projectEnvironmentId),
          projectId: ProjectId.make(controls.projectId),
        },
      ]
    : [];
}

/** Controls narrowed to these projects; none is All projects. */
function withPullRequestProjectScopes<Controls extends ProjectControls>(
  controls: Controls,
  scopes: PullRequestProjectScopes | undefined,
): Controls {
  return {
    ...controls,
    projectId: undefined,
    projectEnvironmentId: undefined,
    projectScopes: normalizePullRequestProjectScopes(scopes),
  };
}

interface PickerProject {
  readonly id: string;
  readonly title: string;
  readonly environmentId: string;
}

/** The key a mobile project picker gives a project; `""` is All projects. */
export const pullRequestProjectPickerKey = (environmentId: string, projectId: string) =>
  JSON.stringify([environmentId, projectId]);

/**
 * A mobile project picker's checkboxes, after its All projects row: each project, then each
 * selected project no longer listed (a removed project or an offline server), so it can still
 * be unchecked. `title` is the one project's name when exactly one is selected.
 */
export function pullRequestProjectPicker(
  projects: ReadonlyArray<PickerProject>,
  controls: ProjectControls,
): {
  readonly rows: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly on: boolean;
  }>;
  readonly count: number;
  readonly title: string | undefined;
} {
  const selected = pullRequestControlsSelectedScopes(controls);
  const selectedKeys = new Set(
    selected.map((scope) => pullRequestProjectPickerKey(scope.environmentId, scope.projectId)),
  );
  const listed = projects.map((project) => {
    const key = pullRequestProjectPickerKey(project.environmentId, project.id);
    return { key, title: project.title, on: selectedKeys.has(key) };
  });
  const listedKeys = new Set(listed.map((row) => row.key));
  const rows = [
    ...listed,
    ...selected.flatMap((scope) => {
      const key = pullRequestProjectPickerKey(scope.environmentId, scope.projectId);
      return listedKeys.has(key) ? [] : [{ key, title: scope.projectId, on: true }];
    }),
  ];
  return {
    rows,
    count: selected.length,
    title: selected.length === 1 ? rows.find((row) => row.on)?.title : undefined,
  };
}

/** Checks or unchecks the picked project; `""` clears to All projects. */
export function togglePullRequestProjectPicker<Controls extends ProjectControls>(
  controls: Controls,
  projects: ReadonlyArray<PickerProject>,
  key: string,
): Controls {
  if (key === "") return withPullRequestProjectScopes(controls, undefined);
  const selected = pullRequestControlsSelectedScopes(controls);
  const current = selected.find(
    (scope) => pullRequestProjectPickerKey(scope.environmentId, scope.projectId) === key,
  );
  if (current) {
    return withPullRequestProjectScopes(
      controls,
      togglePullRequestProjectScope(selected, current, false),
    );
  }
  const project = projects.find(
    (candidate) => pullRequestProjectPickerKey(candidate.environmentId, candidate.id) === key,
  );
  if (!project) return controls;
  return withPullRequestProjectScopes(
    controls,
    togglePullRequestProjectScope(
      selected,
      {
        environmentId: EnvironmentId.make(project.environmentId),
        projectId: ProjectId.make(project.id),
      },
      true,
    ),
  );
}

/** Whether a server holds a project the controls are narrowed to, or any when they are not. */
export function pullRequestControlsServeEnvironment(
  controls: ProjectControls,
  environmentId: string,
): boolean {
  if (controls.projectScopes?.length) {
    return controls.projectScopes.some((scope) => scope.environmentId === environmentId);
  }
  return !controls.projectEnvironmentId || controls.projectEnvironmentId === environmentId;
}

/** The project part of one server's list request. */
export function pullRequestControlsProjectInput(
  controls: ProjectControls,
  environmentId: string,
): { readonly projectId?: ProjectId; readonly projectIds?: ReadonlyArray<ProjectId> } {
  if (controls.projectScopes?.length) {
    const projectIds = [
      ...new Set(
        controls.projectScopes
          .filter((scope) => scope.environmentId === environmentId)
          .map((scope) => scope.projectId),
      ),
    ];
    return { projectIds };
  }
  return controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {};
}

export const PullRequestSavedView = Schema.Struct({
  ...SavedViewIdentity.fields,
  environmentId: Schema.NullOr(Schema.String),
  controls: PullRequestListControls,
  query: Schema.String,
});
export type PullRequestSavedView = typeof PullRequestSavedView.Type;

export const DEFAULT_PR_LIST_CONTROLS: PullRequestListControls = {
  state: "open",
  involvement: "all",
  filters: {},
  sort: "updated",
};

const parseTimestamp = (value: string) => Date.parse(value) || 0;

export function withoutScratchProjectScope(
  controls: PullRequestListControls,
  projects: readonly { id: string; environmentId: string; isScratch?: true }[],
): PullRequestListControls {
  if (controls.projectScopes?.length) {
    const scopes = controls.projectScopes.filter(
      (scope) =>
        !projects.some(
          (project) =>
            project.isScratch &&
            project.id === scope.projectId &&
            project.environmentId === scope.environmentId,
        ),
    );
    return scopes.length === controls.projectScopes.length
      ? controls
      : withPullRequestProjectScopes(controls, scopes);
  }
  return projects.some(
    (project) =>
      project.isScratch &&
      project.id === controls.projectId &&
      project.environmentId === controls.projectEnvironmentId,
  )
    ? { ...controls, projectId: undefined, projectEnvironmentId: undefined }
    : controls;
}

type FilterProject = Parameters<typeof pullRequestFilterProjects>[0][number];

export function pullRequestProjectChoices<
  Project extends FilterProject & { readonly isScratch?: true },
>(
  projects: readonly Project[],
  input: {
    readonly environmentId: string | null;
    readonly controls: PullRequestListControls;
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly servesPullRequests: (environmentId: EnvironmentId) => boolean;
  },
) {
  const selected = pullRequestControlsSelectedScopes(input.controls);
  const isSelected = (project: Project) =>
    pullRequestProjectScopeIncludes(selected, {
      id: ProjectId.make(project.id),
      environmentId: EnvironmentId.make(project.environmentId),
    });
  return pullRequestFilterProjects(
    projects.filter(
      (project) =>
        !project.isScratch &&
        (input.environmentId === null || project.environmentId === input.environmentId) &&
        (input.servesPullRequests(project.environmentId) || isSelected(project)),
    ),
    input.environmentLabels,
    undefined,
    projects.filter(isSelected),
  );
}

export function pullRequestListKey(
  item: Pick<PullRequestListEntry, "host" | "repository" | "number">,
) {
  return `${item.host.toLowerCase()}:${item.repository.toLowerCase()}:${item.number}`;
}

const FILTER_CHOICE_LIMIT = 100;

/**
 * A filter picker's rows: what is picked stays in view, then the loaded rows' values that match,
 * then the host's answers, each once. The host matched its own way (an author's display name, say),
 * so its answers are not narrowed again here.
 */
export function pullRequestFilterChoices(input: {
  readonly selected: readonly string[];
  readonly suggestions: readonly string[];
  readonly hosted: readonly string[];
  readonly query: string;
}): readonly string[] {
  const plain = input.query.trim().toLowerCase();
  const folded = foldPullRequestCompletionSearch(input.query.trim());
  const loaded = input.suggestions.filter(
    (value) =>
      value.toLowerCase().includes(plain) ||
      foldPullRequestCompletionSearch(value).includes(folded),
  );
  return distinctIgnoringCase([
    ...input.selected,
    // Loaded matches alone could fill the list, so the host's answers get room after the first half.
    ...loaded.slice(0, FILTER_CHOICE_LIMIT / 2),
    ...input.hosted,
    ...loaded.slice(FILTER_CHOICE_LIMIT / 2),
  ]).slice(0, FILTER_CHOICE_LIMIT);
}

/** Each value once whatever its case; the first spelling wins. Hosts match labels and logins that way. */
export function distinctIgnoringCase(values: readonly string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const includesIgnoringCase = (values: readonly string[], value: string) =>
  values.some((held) => held.toLowerCase() === value.toLowerCase());

/** The labels picked after `label` is tapped: tapping one already picked, in any case, drops it. */
export function toggledPullRequestLabels(selected: readonly string[], label: string) {
  return includesIgnoringCase(selected, label)
    ? selected.filter((held) => held.toLowerCase() !== label.toLowerCase())
    : [...selected, label].slice(0, 10);
}

export function pullRequestListFacets(entries: readonly PullRequestListEntry[]) {
  return {
    authors: distinctIgnoringCase(
      entries.flatMap((entry) => (entry.author ? [entry.author.login] : [])),
    ).sort((a, b) => a.localeCompare(b)),
    labels: distinctIgnoringCase(
      entries.flatMap((entry) => entry.labels.map((label) => label.name)),
    ).sort((a, b) => a.localeCompare(b)),
    labelColors: pullRequestLabelColors(entries.flatMap((entry) => entry.labels)),
  };
}

/** Each label's dot color by lowercased name; the first usable color a name carries wins. */
export function pullRequestLabelColors(
  labels: readonly { readonly name: string; readonly color: string | null }[],
): Readonly<Record<string, string>> {
  const colors: Record<string, string> = Object.create(null);
  for (const label of labels) {
    const key = label.name.toLowerCase();
    const color = pullRequestLabelColor(label.color);
    if (color && !(key in colors)) colors[key] = color;
  }
  return colors;
}

export function pullRequestLabelColor(color: string | null) {
  const hex = color?.replace(/^#/, "");
  return hex && /^[\da-f]{6}$/i.test(hex) ? `#${hex}` : null;
}

export interface PullRequestListAnsweredHead {
  readonly environmentId: string;
  readonly projectId?: string | undefined;
  readonly projectIds?: readonly string[] | undefined;
  readonly head: Pick<PullRequestListResult, "errors" | "providers" | "viewers">;
}

/**
 * Canonical repository keys (`host/path`, lowercased) mapped to the lowercased viewer logins that
 * listed them without error on a connected environment, so an offline environment's cached rows do
 * not keep closed or merged pull requests in the list for those repositories.
 */
export function pullRequestListCoveredRepositories(
  answeredHeads: readonly PullRequestListAnsweredHead[],
  projects: readonly {
    readonly id: string;
    readonly environmentId: string;
    readonly isScratch?: true;
    readonly repositoryIdentity?: { readonly canonicalKey?: string | null } | null;
  }[],
  connectedEnvironmentIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const covered = new Map<string, Set<string>>();
  for (const source of answeredHeads) {
    if (!connectedEnvironmentIds.has(source.environmentId)) continue;
    const resolveProject = (project: (typeof projects)[number]) => {
      const rawCanonicalKey = project.repositoryIdentity?.canonicalKey?.toLowerCase();
      if (!rawCanonicalKey) return null;
      const slash = rawCanonicalKey.indexOf("/");
      if (slash <= 0) return null;
      const rawHost = rawCanonicalKey.slice(0, slash);
      const rawPath = rawCanonicalKey.slice(slash + 1);
      const provider =
        source.head.providers.find((item) => item.projectIds?.some((id) => id === project.id)) ??
        source.head.providers.find((item) => item.host.toLowerCase() === rawHost);
      const host = provider ? provider.host.toLowerCase() : rawHost;
      return {
        key: sourceControlClients.canonicalRepositoryKey(`${host}/${rawPath}`),
        provider,
        host,
      };
    };
    const failedProjectIds = new Set<string>(source.head.errors.map((error) => error.projectId));
    // The server reads each repository once through the first project that holds it, so an error
    // carries only that project's id; suppress coverage for every checkout of that repository.
    const failedRepositoryKeys = new Set<string>();
    for (const project of projects) {
      if (project.environmentId !== source.environmentId || !failedProjectIds.has(project.id))
        continue;
      const resolved = resolveProject(project);
      if (resolved) failedRepositoryKeys.add(resolved.key);
    }
    const viewersByHost = new Map(
      Object.entries(source.head.viewers).map(([host, viewer]) => [
        host.toLowerCase(),
        viewer.trim().toLowerCase(),
      ]),
    );
    for (const project of projects) {
      if (project.isScratch || project.environmentId !== source.environmentId) continue;
      if (source.projectId !== undefined && project.id !== source.projectId) continue;
      if (source.projectIds !== undefined && !source.projectIds.includes(project.id)) continue;
      if (failedProjectIds.has(project.id)) continue;
      const resolved = resolveProject(project);
      if (!resolved?.provider?.configured || failedRepositoryKeys.has(resolved.key)) continue;
      let viewers = covered.get(resolved.key);
      if (viewers === undefined) {
        viewers = new Set();
        covered.set(resolved.key, viewers);
      }
      const viewer = viewersByHost.get(resolved.host);
      if (viewer) viewers.add(viewer);
    }
  }
  return covered;
}

function pullRequestListEntryRepositoryKey(
  entry: Pick<PullRequestListEntry, "host" | "repository" | "url">,
): string {
  const parsed = sourceControlClients.parseChangeRequestUrl(entry.url);
  if (parsed !== null) {
    const parsedHost = (parsed.link.authority ?? parsed.link.host).toLowerCase();
    const canonicalParsed = sourceControlClients.canonicalRepositoryKey(
      `${parsedHost}/${parsed.link.repository}`.toLowerCase(),
    );
    const entryHost = entry.host.toLowerCase();
    if (parsedHost === entryHost || canonicalParsed.startsWith(`${entryHost}/`)) {
      return canonicalParsed;
    }
  }
  return sourceControlClients.canonicalRepositoryKey(
    `${entry.host}/${entry.repository}`.toLowerCase(),
  );
}

export function filterPullRequestList<
  Entry extends PullRequestListEntry & { environmentId?: string },
>(
  entries: readonly Entry[],
  controls: PullRequestListControls,
  viewers: PullRequestListResult["viewers"],
  query: string,
  localSearchHosts: ReadonlySet<string>,
  connectedEnvironmentIds?: ReadonlySet<string>,
  coveredRepositories?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const normalize = (value: string) => value.toLowerCase();
  const parsed = parsePullRequestQuery(query);
  const words = foldPullRequestCompletionSearch(parsed.text).split(/\s+/).filter(Boolean);
  const filters = combinePullRequestFilters(controls.filters, parsed.filters);
  const hasLabelFilter =
    (filters.labels !== undefined && filters.labels.length > 0) ||
    (filters.excludedLabels !== undefined && filters.excludedLabels.length > 0);
  const included = filters.labels?.map((group) => group.map(normalize));
  const excluded = filters.excludedLabels?.map(normalize);
  const filtered = entries.filter((entry) => {
    if (controls.state !== "all" && entry.state !== controls.state) return false;
    if (
      controls.projectScopes?.length &&
      !controls.projectScopes.some(
        (scope) =>
          scope.projectId === entry.projectId &&
          (entry.environmentId === undefined || scope.environmentId === entry.environmentId),
      )
    )
      return false;
    if (controls.projectId && entry.projectId !== controls.projectId) return false;
    if (controls.projectEnvironmentId && entry.environmentId !== controls.projectEnvironmentId)
      return false;
    const viewerKey = entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host;
    // A row read as another account on its host names that account.
    const viewer = entry.viewer ?? viewers[viewerKey];
    if (controls.involvement === "reviewing" && !entry.viewerReviewRequested) return false;
    if (
      controls.involvement === "authored" &&
      (!viewer || normalize(entry.author?.login ?? "") !== normalize(viewer))
    )
      return false;
    if ((filters.draft === "only" && !entry.isDraft) || (filters.draft === "hide" && entry.isDraft))
      return false;
    if (filters.author) {
      const author = resolvePullRequestAuthorFilter(filters.author, viewer);
      if (normalize(entry.author?.login ?? "") !== normalize(author)) return false;
    }
    if (filters.review && entry.reviewDecision && entry.reviewDecision !== filters.review)
      return false;
    if (filters.review === "none" && entry.reviewDecision) return false;
    if (filters.checks && entry.checksState && entry.checksState !== filters.checks) return false;
    if (hasLabelFilter) {
      const labels = new Set(entry.labels.map((label) => normalize(label.name)));
      if (included?.some((group) => !group.some((label) => labels.has(label)))) return false;
      if (excluded?.some((label) => labels.has(label))) return false;
    }
    if (words.length && localSearchHosts.has(viewerKey)) {
      const text = foldPullRequestCompletionSearch(
        `${entry.repository} #${entry.number} ${entry.title} ${entry.author?.login ?? ""} ${entry.headBranch} ${entry.baseBranch} ${entry.labels.map((label) => label.name).join(" ")}`,
      );
      if (!words.every((word) => text.includes(word))) return false;
    }
    return true;
  });
  const viewerScoped =
    controls.involvement === "authored" ||
    controls.involvement === "reviewing" ||
    (filters.author !== undefined && /^@?me$/i.test(filters.author.trim()));
  const reachable = (entry: Entry) =>
    !connectedEnvironmentIds ||
    (entry.environmentId !== undefined && connectedEnvironmentIds.has(entry.environmentId));
  const unique = new Map<string, Entry>();
  for (const entry of filtered) {
    if (coveredRepositories && !reachable(entry)) {
      const coveredViewers = coveredRepositories.get(pullRequestListEntryRepositoryKey(entry));
      if (coveredViewers !== undefined) {
        if (!viewerScoped) continue;
        const viewerKey = entry.environmentId ? `${entry.environmentId} ${entry.host}` : entry.host;
        const entryViewer = (entry.viewer ?? viewers[viewerKey])?.trim().toLowerCase();
        if (entryViewer && coveredViewers.has(entryViewer)) continue;
      }
    }
    const key = pullRequestListKey(entry);
    const held = unique.get(key);
    if (!held || (!reachable(held) && reachable(entry))) unique.set(key, entry);
  }
  if (unique.size < 2) return [...unique.values()];
  const sortByCreated = controls.sort === "created";
  const direction = controls.sort === "oldest" ? 1 : -1;
  return Array.from(unique.values(), (entry) => ({
    entry,
    timestamp: parseTimestamp(sortByCreated ? entry.createdAt : entry.updatedAt),
  }))
    .sort((a, b) => direction * (a.timestamp - b.timestamp))
    .map(({ entry }) => entry);
}

export type PullRequestSavedViewScope = Pick<
  PullRequestSavedView,
  "environmentId" | "controls" | "query"
>;

export function pullRequestViewMatches(
  view: PullRequestSavedViewScope,
  scope: PullRequestSavedViewScope,
) {
  const key = ({ environmentId, controls, query }: PullRequestSavedViewScope) =>
    JSON.stringify([
      environmentId,
      query.trim(),
      controls.state,
      controls.involvement,
      controls.sort,
      controls.projectId,
      controls.projectEnvironmentId,
      sortedPullRequestProjectScopes(controls.projectScopes),
      controls.filters.draft,
      controls.filters.review,
      controls.filters.checks,
      controls.filters.author,
      controls.filters.labels
        ?.map((group) => [...group].sort())
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      controls.filters.excludedLabels ? [...controls.filters.excludedLabels].sort() : undefined,
    ]);
  return key(view) === key(scope);
}

/** Whether a list row would draw the same; rows are rebuilt on every answer. */
export function pullRequestListRowsAreEqual(
  previous: PullRequestListEntry & { readonly environmentId?: string },
  next: PullRequestListEntry & { readonly environmentId?: string },
) {
  return (
    previous === next ||
    (previous.environmentId === next.environmentId &&
      previous.projectId === next.projectId &&
      previous.host === next.host &&
      previous.repository === next.repository &&
      previous.number === next.number &&
      previous.title === next.title &&
      previous.url === next.url &&
      previous.state === next.state &&
      previous.visibility === next.visibility &&
      previous.isDraft === next.isDraft &&
      previous.mergeability === next.mergeability &&
      previous.baseBranch === next.baseBranch &&
      previous.updatedAt === next.updatedAt &&
      previous.additions === next.additions &&
      previous.deletions === next.deletions &&
      previous.checksState === next.checksState &&
      previous.reviewDecision === next.reviewDecision &&
      previous.viewerReviewRequested === next.viewerReviewRequested &&
      previous.author?.login === next.author?.login &&
      previous.author?.avatarUrl === next.author?.avatarUrl &&
      previous.stack?.position === next.stack?.position &&
      previous.stack?.size === next.stack?.size &&
      previous.labels.length === next.labels.length &&
      previous.labels.every(
        (label, index) =>
          label.name === next.labels[index]?.name && label.color === next.labels[index]?.color,
      ))
  );
}
