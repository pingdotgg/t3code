import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  IssueInvolvement,
  IssueListState,
} from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";
import type { ProjectItem } from "../../model.ts";
import type { IssuesSearch } from "./issuesRoute.ts";

const TEXT_MAX = 200;
const LABELS_MAX = 20;
const Bounded = Schema.String.check(Schema.isMaxLength(TEXT_MAX));

/**
 * apps/web's IssueListPreferencesSchema: what the issues page remembers between visits and what a
 * saved issue view holds. The same shape, so both apps share `t3.issues.*`.
 */
export const IssueListPreferences = Schema.Struct({
  who: IssueInvolvement,
  status: IssueListState,
  hideProjects: Schema.optional(
    Schema.Array(Schema.Tuple([EnvironmentId, ProjectId])).check(
      Schema.isMaxLength(ISSUE_LIST_MAX_EXCLUDED_PROJECTS),
    ),
  ),
  host: Schema.optional(Bounded),
  q: Schema.optional(Bounded),
  label: Schema.optional(Schema.Array(Bounded).check(Schema.isMaxLength(LABELS_MAX))),
  assignee: Schema.optional(Bounded),
  order: Schema.optional(Schema.Literal("created")),
});
export type IssueListPreferences = typeof IssueListPreferences.Type;

export const issueListPreferencesStore = storedJson("t3.issues.preferences", IssueListPreferences);

const filterTextGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cut between grapheme clusters so a flag or joined emoji is never left half drawn. */
export function boundIssueFilterText(value: string): string {
  if (value.length <= TEXT_MAX) return value;
  let end = 0;
  for (const { index, segment } of filterTextGraphemes.segment(value)) {
    if (index + segment.length > TEXT_MAX) break;
    end = index + segment.length;
  }
  return value.slice(0, end);
}

/**
 * The search's list controls in apps/web's shape. This page filters by one label, so it stores a
 * list of one; its hidden projects gain the environment each belongs to.
 */
export function preferencesOfIssueSearch(
  search: IssuesSearch,
  projects: ReadonlyArray<ProjectItem>,
): IssueListPreferences {
  const hidden = (search.hideProjects ?? []).flatMap((projectId) =>
    projects
      .filter((project) => project.id === projectId)
      .map((project) => [project.environmentId, projectId] as const),
  );
  const host = search.host ? boundIssueFilterText(search.host) : "";
  const q = search.q ? boundIssueFilterText(search.q) : "";
  const label = search.label
    ?.slice(0, LABELS_MAX)
    .map(boundIssueFilterText)
    .filter((entry) => entry.length > 0);
  const assignee = search.assignee ? boundIssueFilterText(search.assignee) : "";
  return {
    who: search.who,
    status: search.status,
    ...(hidden.length > 0
      ? { hideProjects: hidden.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS) }
      : {}),
    ...(host ? { host } : {}),
    ...(q ? { q } : {}),
    ...(label?.length ? { label } : {}),
    ...(assignee ? { assignee } : {}),
    ...(search.order === "created" ? { order: "created" as const } : {}),
  };
}

/** apps/web's issueViewMatches: equal preferences, whatever order the lists are in. */
export const issuePreferencesKey = (preferences: IssueListPreferences) =>
  JSON.stringify({
    ...preferences,
    label: preferences.label?.toSorted(),
    hideProjects: preferences.hideProjects?.map((pair) => JSON.stringify(pair)).toSorted(),
  });

/**
 * The search patch that applies stored preferences. This page filters by one label, so a view
 * saved with several in apps/web applies its first.
 */
export const issueSearchPatchOfPreferences = (preferences: IssueListPreferences) => ({
  who: preferences.who,
  status: preferences.status,
  order: preferences.order ?? ("updated" as const),
  q: preferences.q,
  host: preferences.host,
  label:
    preferences.label === undefined || preferences.label.length === 0
      ? undefined
      : preferences.label,
  assignee: preferences.assignee,
  hideProjects: preferences.hideProjects?.length
    ? preferences.hideProjects.map(([, projectId]) => projectId)
    : undefined,
});

/** The page's search for the stored filters; none stored opens the defaults. */
export function storedIssueSearch(): IssuesSearch {
  const stored = issueListPreferencesStore.read();
  if (stored._tag === "None") return { status: "open", who: "all", order: "updated" };
  const patch = issueSearchPatchOfPreferences(stored.value);
  return {
    status: patch.status,
    who: patch.who,
    order: patch.order,
    ...(patch.q ? { q: patch.q } : {}),
    ...(patch.host ? { host: patch.host } : {}),
    ...(patch.label ? { label: patch.label } : {}),
    ...(patch.assignee ? { assignee: patch.assignee } : {}),
    ...(patch.hideProjects ? { hideProjects: patch.hideProjects } : {}),
  };
}
