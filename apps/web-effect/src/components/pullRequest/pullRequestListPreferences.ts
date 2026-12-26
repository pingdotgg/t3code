import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListState,
} from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";
import { PullRequestListSort, type PullRequestsSearch } from "./pullRequestsRoute.ts";

const TEXT_MAX = 200;
const LABELS_MAX = 10;
const Bounded = Schema.String.check(Schema.isMaxLength(TEXT_MAX));

/**
 * apps/web's `t3.pullRequests.preferences`: the list's last filters, which opening the page from
 * the sidebar or the palette restores. The same key and shape, so both apps share them.
 */
export const PullRequestListPreferences = Schema.Struct({
  involvement: PullRequestInvolvement,
  state: PullRequestListState,
  environmentId: Schema.optional(EnvironmentId),
  projectId: Schema.optional(ProjectId),
  host: Schema.optional(Bounded),
  q: Schema.optional(Bounded),
  draft: PullRequestListFilters.fields.draft,
  review: PullRequestListFilters.fields.review,
  checks: PullRequestListFilters.fields.checks,
  author: Schema.optional(Bounded),
  labels: Schema.optional(Schema.Array(Bounded).check(Schema.isMaxLength(LABELS_MAX))),
  sort: Schema.optional(PullRequestListSort),
});
export type PullRequestListPreferences = typeof PullRequestListPreferences.Type;

/** apps/web's pullRequestViewMatches: the same preferences, whatever order the labels are in. */
export const preferencesKey = (preferences: PullRequestListPreferences) =>
  JSON.stringify({ ...preferences, labels: preferences.labels?.toSorted() });

/** The search patch that applies stored preferences: every list control, the open row kept. */
export const searchPatchOfPreferences = (preferences: PullRequestListPreferences) => ({
  involvement: preferences.involvement,
  state: preferences.state,
  sort: preferences.sort ?? ("ready" as const),
  draft: preferences.draft ?? ("all" as const),
  review: preferences.review ?? ("all" as const),
  checks: preferences.checks ?? ("all" as const),
  environmentId: preferences.environmentId,
  projectId: preferences.projectId,
  host: preferences.host,
  q: preferences.q,
  author: preferences.author,
  labels: preferences.labels?.length ? preferences.labels : undefined,
});

export const pullRequestListPreferencesStore = storedJson(
  "t3.pullRequests.preferences",
  PullRequestListPreferences,
);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cut between grapheme clusters so a flag or joined emoji is never left half drawn. */
function boundPullRequestFilterText(value: string): string {
  if (value.length <= TEXT_MAX) return value;
  let end = 0;
  for (const { index, segment } of graphemes.segment(value)) {
    if (index + segment.length > TEXT_MAX) break;
    end = index + segment.length;
  }
  return value.slice(0, end);
}

/** The search's list filters, as apps/web stores them: defaults and the open row left out. */
export function preferencesOfSearch(search: PullRequestsSearch): PullRequestListPreferences {
  return {
    involvement: search.involvement,
    state: search.state,
    ...(search.environmentId ? { environmentId: search.environmentId } : {}),
    ...(search.projectId ? { projectId: search.projectId } : {}),
    ...(search.host ? { host: boundPullRequestFilterText(search.host) } : {}),
    ...(search.q ? { q: boundPullRequestFilterText(search.q) } : {}),
    ...(search.draft === "all" ? {} : { draft: search.draft }),
    ...(search.review === "all" ? {} : { review: search.review }),
    ...(search.checks === "all" ? {} : { checks: search.checks }),
    ...(search.author ? { author: boundPullRequestFilterText(search.author) } : {}),
    ...(search.labels?.length
      ? { labels: search.labels.slice(0, LABELS_MAX).map(boundPullRequestFilterText) }
      : {}),
    ...(search.sort === "ready" ? {} : { sort: search.sort }),
  };
}

/** The page's search for the stored filters; none stored opens the defaults. */
export function storedListSearch(): PullRequestsSearch {
  const stored = pullRequestListPreferencesStore.read();
  const preferences =
    stored._tag === "Some" ? stored.value : { involvement: "all" as const, state: "open" as const };
  return {
    involvement: preferences.involvement,
    state: preferences.state,
    sort: preferences.sort ?? "ready",
    draft: preferences.draft ?? "all",
    review: preferences.review ?? "all",
    checks: preferences.checks ?? "all",
    ...(preferences.environmentId ? { environmentId: preferences.environmentId } : {}),
    ...(preferences.projectId ? { projectId: preferences.projectId } : {}),
    ...(preferences.host ? { host: preferences.host } : {}),
    ...(preferences.q ? { q: preferences.q } : {}),
    ...(preferences.author ? { author: preferences.author } : {}),
    ...(preferences.labels?.length ? { labels: preferences.labels } : {}),
  };
}
