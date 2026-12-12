import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  ISSUE_LIST_RAW_QUERY_MAX_LENGTH,
  IssueInvolvement,
  IssueListState,
  ProjectId,
} from "@t3tools/contracts";

/**
 * What the issues page remembers between visits; the selection in the URL is not part of it.
 * `who` and `status` rather than `involvement` and `state`: the router merges every route's
 * search into one type for `navigate`, and sharing the pull-request page's key names would widen
 * its own literal unions with this page's values.
 */
export interface IssueListPreferences {
  readonly who: IssueInvolvement;
  readonly status: IssueListState;
  /** Projects left out of the list, so a project added later shows. */
  readonly hideProjects?: ReadonlyArray<readonly [EnvironmentId, ProjectId]> | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  /** Raw tracker search query run across the host (e.g. GitHub `user:@me archived:false`). */
  readonly rawQuery?: string | undefined;
  /** `label`, `assignee` and `order` for the same reason: the pull-request page has `labels` and `sort`. */
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
}

const DEFAULT_ISSUE_LIST_PREFERENCES = {
  who: "all",
  status: "open",
} as const satisfies IssueListPreferences;

const STORAGE_KEY = "t3.issues.preferences";

const TEXT_MAX = 200;
const LABELS_MAX = 20;
const BoundedPreference = Schema.String.check(Schema.isMaxLength(TEXT_MAX));
const BoundedRawQuery = Schema.String.check(Schema.isMaxLength(ISSUE_LIST_RAW_QUERY_MAX_LENGTH));
const filterTextGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function boundIssueFilterText(value: string, max = TEXT_MAX): string {
  if (value.length <= max) return value;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let end = 0;
  for (const { index, segment } of filterTextGraphemes.segment(value)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  return value.slice(0, end);
}
export const IssueListPreferencesSchema = Schema.Struct({
  who: IssueInvolvement,
  status: IssueListState,
  hideProjects: Schema.optional(
    Schema.Array(Schema.Tuple([EnvironmentId, ProjectId])).check(
      Schema.isMaxLength(ISSUE_LIST_MAX_EXCLUDED_PROJECTS),
    ),
  ),
  host: Schema.optional(BoundedPreference),
  q: Schema.optional(BoundedPreference),
  rawQuery: Schema.optional(BoundedRawQuery),
  label: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(LABELS_MAX))),
  assignee: Schema.optional(BoundedPreference),
  order: Schema.optional(Schema.Literal("created")),
});
const decodePreferences = Schema.decodeUnknownOption(IssueListPreferencesSchema);

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

function storage(): PreferenceStorage | undefined {
  return typeof window === "undefined" ? undefined : window.localStorage;
}

/** Only list controls are remembered. The selected issue remains a URL and right-panel concern. */
export function issueListPreferences(search: {
  readonly who: IssueInvolvement;
  readonly status: IssueListState;
  readonly hideProjects?: ReadonlyArray<readonly [EnvironmentId, ProjectId]> | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  readonly rawQuery?: string | undefined;
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
}): IssueListPreferences {
  const host = search.host ? boundIssueFilterText(search.host) : "";
  const q = search.q ? boundIssueFilterText(search.q) : "";
  const rawQueryTrimmed = search.rawQuery?.trim();
  const rawQuery = rawQueryTrimmed
    ? boundIssueFilterText(rawQueryTrimmed, ISSUE_LIST_RAW_QUERY_MAX_LENGTH).trim()
    : "";
  const label = search.label
    ?.slice(0, LABELS_MAX)
    .map((entry) => boundIssueFilterText(entry))
    .filter((entry) => entry.length > 0);
  const assignee = search.assignee ? boundIssueFilterText(search.assignee) : "";
  return {
    who: search.who,
    status: search.status,
    ...(search.hideProjects?.length
      ? { hideProjects: search.hideProjects.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS) }
      : {}),
    ...(host ? { host } : {}),
    ...(q ? { q } : {}),
    ...(rawQuery ? { rawQuery } : {}),
    ...(label?.length ? { label } : {}),
    ...(assignee ? { assignee } : {}),
    ...(search.order ? { order: search.order } : {}),
  };
}

export function readIssueListPreferences(): IssueListPreferences {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_ISSUE_LIST_PREFERENCES;
    const decoded = decodePreferences(JSON.parse(raw));
    return decoded._tag === "Some"
      ? issueListPreferences(decoded.value)
      : DEFAULT_ISSUE_LIST_PREFERENCES;
  } catch {
    return DEFAULT_ISSUE_LIST_PREFERENCES;
  }
}

export function writeIssueListPreferences(preferences: IssueListPreferences): void {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(issueListPreferences(preferences)));
  } catch {
    // Storage can be full or forbidden; the page still works with defaults.
  }
}
