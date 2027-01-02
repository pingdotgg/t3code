import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Router from "effect/ui/Router";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_CANDIDATES_QUERY_MAX_LENGTH,
  IssueCandidates,
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  IssueTrackerSummary,
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  type IssueListInput,
} from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { boundIssueFilterText } from "./issueListPreferences.ts";
import { IssueRefArgs, IssueScopeArgs, issueRefKey, toIssueScopeRef } from "./issueRef.ts";
import type { IssuesSearch } from "./issuesRoute.ts";
import { foldSearchText } from "@t3tools/shared/path";

export type IssueSearchPatch = Router.SearchPatch<{ readonly search: IssuesSearch }>;

const decodeProjectId = Schema.decodeOption(ProjectId);

/** What the tracker reads take. */
export const ListArgs = Schema.Struct({
  state: IssueListState,
  involvement: IssueInvolvement,
  sort: IssueListSort,
  projectId: Schema.NullOr(ProjectId),
  host: Schema.String,
  labels: Schema.Array(Schema.String),
  assignee: Schema.String,
  query: Schema.String,
  hiddenProjects: Schema.Array(ProjectId),
  /** The machines connected now: one that connects later is read too. */
  connected: Schema.Array(EnvironmentId),
});
export type ListArgs = typeof ListArgs.Type;

// apps/web cuts each URL filter to 200 characters, between grapheme clusters.
const boundedText = (value: string | undefined) => boundIssueFilterText((value ?? "").trim());

export const listArgsOf = (
  search: IssuesSearch,
  connected: ReadonlyArray<EnvironmentId> = [],
): ListArgs => ({
  state: search.status,
  involvement: search.who,
  sort: search.order,
  projectId: search.projectId ?? null,
  host: boundedText(search.host),
  labels: (search.label ?? [])
    .map(boundedText)
    .filter((label) => label !== "")
    .slice(0, 20),
  assignee: boundedText(search.assignee),
  query: boundedText(search.q),
  hiddenProjects: search.hideProjects ?? [],
  connected,
});

function listInput(
  args: ListArgs,
  cursors: SourceControlApi.EnvironmentCursors | null,
): Omit<IssueListInput, "cursors"> & { readonly cursors?: SourceControlApi.EnvironmentCursors } {
  return {
    state: args.state,
    involvement: args.involvement,
    sort: args.sort,
    limit: 50,
    ...(args.projectId === null ? {} : { projectId: args.projectId }),
    ...(args.hiddenProjects.length === 0
      ? {}
      : {
          excludeProjectIds: args.hiddenProjects.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS),
        }),
    ...(args.host === "" ? {} : { host: args.host }),
    ...(args.labels.length === 0 ? {} : { labels: args.labels }),
    ...(args.assignee === "" ? {} : { assignee: args.assignee }),
    ...(args.query.length === 0 ? {} : { query: args.query }),
    ...(cursors === null ? {} : { cursors }),
  };
}

const ListPage = Schema.Struct({
  /** The query text the trackers were asked, so rows held for another one can be told apart. */
  query: Schema.String,
  entries: Schema.Array(SourceControlApi.ListedIssue),
  trackers: Schema.Array(IssueTrackerSummary),
  errors: Schema.Array(Schema.String),
  nextCursors: SourceControlApi.EnvironmentCursors,
  scopes: Schema.Array(IssueScopeArgs),
});
export type ListPage = typeof ListPage.Type;

export const IssueListTag = Query.Tag("issues/list");

export class ListIssues extends Query.InfiniteService<ListIssues>()("issues/ListIssues", {
  args: { filters: ListArgs },
  page: ListPage,
  items: (page) => page.entries,
  key: (entry) => issueRefKey(entry),
  error: SourceControlApi.SourceControlError,
  cursor: SourceControlApi.EnvironmentCursors,
  next: (page) =>
    Object.keys(page.nextCursors).length > 0 ? Option.some(page.nextCursors) : Option.none(),
  staleTime: "30 seconds",
  tags: [IssueListTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ filters }, cursor) =>
        api.listIssues(listInput(filters, Option.getOrNull(cursor))).pipe(
          Effect.map((result) => ({
            query: filters.query,
            entries: result.entries,
            trackers: result.trackers,
            errors: result.errors.map((e) => `${e.projectTitle}: ${e.message}`),
            nextCursors: result.nextCursors,
            scopes: result.scopes.map((scope) => ({
              environmentId: scope.environmentId,
              projectId: scope.projectId,
              tracker: scope.tracker,
              host: scope.host ?? "",
              scope: scope.scope,
            })),
          })),
        );
    }),
  );
}

/** Reads the list again from its first page. */
export class RefreshIssues extends Command.Service<RefreshIssues>()("issues/RefreshIssues", {
  args: {},
  success: Component.Noop,
  invalidates: () => [IssueListTag],
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

export const entryRef = (entry: SourceControlApi.ListedIssue): IssueRefArgs => ({
  environmentId: entry.environmentId,
  projectId: entry.projectId,
  tracker: entry.tracker,
  host: entry.host,
  scope: entry.scope,
  key: entry.key,
});

export function selectedOf(search: IssuesSearch): IssueRefArgs | null {
  return search.tracker !== undefined &&
    search.scope !== undefined &&
    search.key !== undefined &&
    search.selectedEnvironmentId !== undefined &&
    search.selectedProjectId !== undefined
    ? {
        environmentId: search.selectedEnvironmentId,
        projectId: search.selectedProjectId,
        tracker: search.tracker,
        host: search.selectedHost ?? "",
        scope: search.scope,
        key: search.key,
      }
    : null;
}

export const selectPatch = (ref: IssueRefArgs | null): IssueSearchPatch => ({
  tracker: ref?.tracker,
  scope: ref?.scope,
  key: ref?.key,
  selectedEnvironmentId: ref?.environmentId,
  selectedProjectId: ref?.projectId,
  selectedHost: ref === null || ref.host === "" ? undefined : ref.host,
});

const isListState = Schema.is(IssueListState);
const isInvolvement = Schema.is(IssueInvolvement);
const isSort = Schema.is(IssueListSort);

/** The search patch a menu pick asks for, or null when the pick changes nothing. */
export function pickFilter(
  search: IssuesSearch,
  group: string,
  value: string,
): IssueSearchPatch | null {
  const all = value === "all";
  switch (group) {
    case "state":
      return isListState(value) ? { status: value } : null;
    case "involvement":
      return isInvolvement(value) ? { who: value } : null;
    case "sort":
      return isSort(value) ? { order: value } : null;
    case "host":
      return { host: all ? undefined : value };
    case "label": {
      // A label is a checkbox, as apps/web's: each toggles, and at most 20 apply.
      const picked = search.label ?? [];
      const next = picked.includes(value)
        ? picked.filter((name) => name !== value)
        : [...picked, value].slice(0, 20);
      return { label: next.length === 0 ? undefined : next };
    }
    case "assignee":
      return { assignee: all ? undefined : value };
    case "projects": {
      if (all) return { projectId: undefined, hideProjects: undefined };
      // The menu's values are the projects' ids, as plain strings.
      const picked = Option.getOrUndefined(decodeProjectId(value));
      if (picked === undefined) return null;
      const hidden = search.hideProjects ?? [];
      const next = hidden.includes(picked)
        ? hidden.filter((id) => id !== picked)
        : [...hidden, picked];
      return { projectId: undefined, hideProjects: next.length === 0 ? undefined : next };
    }
    default:
      return null;
  }
}

/** Every filter back to its default but the state, as apps/web's "Clear filters". */
export const CLEAR_FILTERS: IssueSearchPatch = {
  who: undefined,
  order: undefined,
  q: undefined,
  host: undefined,
  label: undefined,
  assignee: undefined,
  projectId: undefined,
  hideProjects: undefined,
};

export const activeFilterCount = (search: IssuesSearch) =>
  [
    search.status !== "open",
    search.who !== "all",
    search.projectId !== undefined,
    (search.hideProjects ?? []).length > 0,
    search.host !== undefined,
    search.assignee !== undefined,
    // apps/web counts each label.
    ...(search.label ?? []),
  ].filter(Boolean).length;

export interface IssueListData {
  readonly entries: ReadonlyArray<SourceControlApi.ListedIssue>;
  readonly trackers: ReadonlyArray<IssueTrackerSummary>;
  readonly errors: ReadonlyArray<string>;
  readonly scopes: ReadonlyArray<IssueScopeArgs>;
}

export function listDataOf(
  pages: ReadonlyArray<ListPage>,
  entries: ReadonlyArray<SourceControlApi.ListedIssue>,
): IssueListData {
  return {
    entries,
    trackers: pages[0]?.trackers ?? [],
    errors: pages.flatMap((page) => page.errors),
    scopes: pages.find((page) => page.scopes.length > 0)?.scopes ?? [],
  };
}

const trackerKey = (tracker: string, host: string) => `${tracker} ${host.toLowerCase()}`;

/** The rows the list shows, grouped by tracker; keyboard navigation walks them in order. */
export function visibleIssues(data: IssueListData, typedQuery: string, answered: boolean) {
  const needle = foldSearchText(typedQuery.trim());
  const searching = new Set(
    data.trackers
      .filter((tracker) => answered && tracker.capabilities?.search === true)
      .map((tracker) => trackerKey(tracker.tracker, tracker.host)),
  );
  const matched = data.entries.filter(
    (issue) =>
      needle.length === 0 ||
      searching.has(trackerKey(issue.tracker, issue.host)) ||
      foldSearchText(issue.title).includes(needle) ||
      foldSearchText(issue.displayKey).includes(needle),
  );
  const byTracker = new Map<string, Array<SourceControlApi.ListedIssue>>();
  for (const issue of matched) {
    const key = trackerKey(issue.tracker, issue.host);
    const list = byTracker.get(key);
    if (list === undefined) byTracker.set(key, [issue]);
    else list.push(issue);
  }
  // apps/web's groupIssues: one group per tracker, in key order.
  const trackerGroups = data.trackers
    .map((tracker) => {
      const key = trackerKey(tracker.tracker, tracker.host);
      return {
        key,
        tracker: tracker as IssueTrackerSummary | null,
        entries: byTracker.get(key) ?? [],
      };
    })
    .toSorted((a, b) => a.key.localeCompare(b.key));
  const known = new Set(trackerGroups.map((group) => group.key));
  const orphans = matched.filter((e) => !known.has(trackerKey(e.tracker, e.host)));
  const groups =
    orphans.length > 0 || trackerGroups.length === 0
      ? [...trackerGroups, { key: "other", tracker: null, entries: orphans }]
      : trackerGroups;
  return { needle, groups, visible: groups.flatMap((group) => group.entries) };
}

/** One tracker scope's labels and people, for the Filters menu's Labels and Assignee submenus. */
export class GetIssueCandidates extends Query.Service<GetIssueCandidates>()(
  "issues/GetIssueCandidates",
  {
    args: IssueScopeArgs.fields,
    success: IssueCandidates,
    error: SourceControlApi.SourceControlError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) => (scope) => api.issueCandidates(toIssueScopeRef(scope)),
    ),
  );
}

/** apps/web's assignee search: one scope's tracker asked for people matching `query`, such as an email. */
export class SearchIssueAssignees extends Query.Service<SearchIssueAssignees>()(
  "issues/SearchIssueAssignees",
  {
    args: { ...IssueScopeArgs.fields, query: Schema.String },
    success: IssueCandidates,
    error: SourceControlApi.SourceControlError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ query, ...scope }) =>
          api.issueCandidates({ ...toIssueScopeRef(scope), query }),
    ),
  );
}

/** What the trackers' people search is asked: the typed text, unless it is too long to send. */
export function assigneeSearchQuery(typed: string): string {
  const trimmed = typed.trim();
  return trimmed.length <= ISSUE_CANDIDATES_QUERY_MAX_LENGTH ? trimmed : "";
}

/**
 * apps/web's issueFilterLabelChoices / issueFilterAssigneeChoices: picks the tracker didn't offer
 * lead, so they can still be seen and cleared; then every choice that matches the submenu's search.
 * What a tracker's own search `found` matches whatever was typed, such as an email.
 */
export function issueFilterChoices<A>(
  known: ReadonlyArray<A>,
  picked: ReadonlyArray<string>,
  query: string,
  keyOf: (choice: A) => string,
  fieldsOf: (choice: A) => ReadonlyArray<string | null | undefined>,
  missing: (key: string) => A,
  found: ReadonlyArray<A> = [],
): ReadonlyArray<A> {
  const needle = foldSearchText(query.trim());
  const knownKeys = new Set(known.map(keyOf));
  const foundKeys = new Set(found.map(keyOf));
  return [
    ...[...new Set(picked)]
      .filter((key) => !knownKeys.has(key) && !foundKeys.has(key))
      .map(missing),
    ...known,
    ...found.filter((choice) => !knownKeys.has(keyOf(choice))),
  ].filter(
    (choice) =>
      needle.length === 0 ||
      foundKeys.has(keyOf(choice)) ||
      fieldsOf(choice).some((field) => field != null && foldSearchText(field).includes(needle)),
  );
}
