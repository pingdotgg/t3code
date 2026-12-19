import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  PULL_REQUEST_LIST_PROJECT_LIMIT,
  ProjectId,
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListState,
} from "@t3tools/contracts";

export const PullRequestListSort = Schema.Literals([
  "ready",
  "blocked",
  "updated",
  "newest",
  "oldest",
  "largest",
  "smallest",
]);
export type PullRequestListSort = typeof PullRequestListSort.Type;

export const PullRequestProjectScopes = Schema.Array(
  Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
).check(Schema.isMaxLength(PULL_REQUEST_LIST_PROJECT_LIMIT));

export interface PullRequestListPreferences {
  readonly involvement: PullRequestInvolvement;
  readonly state: PullRequestListState;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectScopes?: typeof PullRequestProjectScopes.Type | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  readonly draft?: "only" | "hide" | undefined;
  readonly review?: NonNullable<PullRequestListFilters["review"]> | undefined;
  readonly checks?: NonNullable<PullRequestListFilters["checks"]> | undefined;
  readonly author?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly sort?: PullRequestListSort | undefined;
}

export type PullRequestListPreferencePatch = {
  [Key in keyof PullRequestListPreferences]?: PullRequestListPreferences[Key] | undefined;
};

const DEFAULT_PULL_REQUEST_LIST_PREFERENCES = {
  involvement: "all",
  state: "open",
} as const satisfies PullRequestListPreferences;

const TEXT_MAX = 200;
const LABELS_MAX = 10;
const BoundedPreference = Schema.String.check(Schema.isMaxLength(TEXT_MAX));
const filterTextGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function boundPullRequestFilterText(value: string): string {
  if (value.length <= TEXT_MAX) return value;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let end = 0;
  for (const { index, segment } of filterTextGraphemes.segment(value)) {
    if (index + segment.length > TEXT_MAX) break;
    end = index + segment.length;
  }
  return value.slice(0, end);
}
export const PullRequestListPreferencesSchema = Schema.Struct({
  involvement: PullRequestInvolvement,
  state: PullRequestListState,
  environmentId: Schema.optional(EnvironmentId),
  projectId: Schema.optional(ProjectId),
  projectScopes: Schema.optional(PullRequestProjectScopes),
  host: Schema.optional(BoundedPreference),
  q: Schema.optional(BoundedPreference),
  draft: PullRequestListFilters.fields.draft,
  review: PullRequestListFilters.fields.review,
  checks: PullRequestListFilters.fields.checks,
  author: Schema.optional(BoundedPreference),
  labels: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(LABELS_MAX))),
  sort: Schema.optional(PullRequestListSort),
});

const decodePullRequestListPreferences = Schema.decodeUnknownOption(
  PullRequestListPreferencesSchema,
);
const PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY = "t3.pullRequests.preferences";
type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

function resolvePreferenceStorage(
  storage: PreferenceStorage | undefined,
): PreferenceStorage | undefined {
  return storage ?? (typeof window === "undefined" ? undefined : window.localStorage);
}

export function pullRequestListPreferences(
  search: PullRequestListPreferences | typeof PullRequestListPreferencesSchema.Type,
): PullRequestListPreferences {
  return {
    involvement: search.involvement,
    state: search.state,
    ...(search.environmentId ? { environmentId: search.environmentId } : {}),
    ...(search.projectScopes?.length
      ? {
          projectScopes: search.projectScopes.map(({ environmentId, projectId }) => ({
            environmentId,
            projectId,
          })),
        }
      : search.projectId
        ? { projectId: search.projectId }
        : {}),
    ...(search.host ? { host: boundPullRequestFilterText(search.host) } : {}),
    ...(search.q ? { q: boundPullRequestFilterText(search.q) } : {}),
    ...(search.draft ? { draft: search.draft } : {}),
    ...(search.review ? { review: search.review } : {}),
    ...(search.checks ? { checks: search.checks } : {}),
    ...(search.author ? { author: boundPullRequestFilterText(search.author) } : {}),
    ...(search.labels?.length
      ? { labels: search.labels.slice(0, LABELS_MAX).map(boundPullRequestFilterText) }
      : {}),
    ...(search.sort && search.sort !== "ready" ? { sort: search.sort } : {}),
  };
}

export function readPullRequestListPreferences(
  storage?: PreferenceStorage,
): PullRequestListPreferences {
  try {
    const raw = resolvePreferenceStorage(storage)?.getItem(
      PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY,
    );
    if (!raw) return DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
    const decoded = decodePullRequestListPreferences(JSON.parse(raw));
    return decoded._tag === "Some"
      ? pullRequestListPreferences(decoded.value)
      : DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
  } catch {
    return DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
  }
}

export function writePullRequestListPreferences(
  preferences: PullRequestListPreferences,
  storage?: PreferenceStorage,
): void {
  try {
    resolvePreferenceStorage(storage)?.setItem(
      PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY,
      JSON.stringify(pullRequestListPreferences(preferences)),
    );
  } catch {}
}
