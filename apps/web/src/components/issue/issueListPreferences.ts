import * as Schema from "effect/Schema";

import {
  DEFAULT_ISSUE_INVOLVEMENT,
  type IssueListGroupBy,
} from "@t3tools/client-runtime/issue-list";
import {
  EnvironmentId,
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  ISSUE_LIST_MAX_SCOPES,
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
  /** Standalone tracker scopes picked directly on the Issues page (Jira project keys, Linear team keys). */
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly q?: string | undefined;
  /** `label`, `assignee` and `order` for the same reason: the pull-request page has `labels` and `sort`. */
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
  readonly groupBy?: Exclude<IssueListGroupBy, "tracker"> | undefined;
}

export const DEFAULT_ISSUE_LIST_PREFERENCES = {
  who: DEFAULT_ISSUE_INVOLVEMENT,
  status: "open",
} as const satisfies IssueListPreferences;

const STORAGE_KEY = "t3.issues.preferences";

const TEXT_MAX = 200;
const LABELS_MAX = 20;
const BoundedPreference = Schema.String.check(Schema.isMaxLength(TEXT_MAX));
const filterTextGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function boundIssueFilterText(value: string): string {
  if (value.length <= TEXT_MAX) return value;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let end = 0;
  for (const { index, segment } of filterTextGraphemes.segment(value)) {
    if (index + segment.length > TEXT_MAX) break;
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
  scopes: Schema.optional(
    Schema.Array(BoundedPreference).check(Schema.isMaxLength(ISSUE_LIST_MAX_SCOPES)),
  ),
  q: Schema.optional(BoundedPreference),
  label: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(LABELS_MAX))),
  assignee: Schema.optional(BoundedPreference),
  order: Schema.optional(Schema.Literal("created")),
  groupBy: Schema.optional(Schema.Literals(["project", "status", "assignee"])),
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
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly q?: string | undefined;
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
  readonly groupBy?: Exclude<IssueListGroupBy, "tracker"> | undefined;
}): IssueListPreferences {
  const scopes = (() => {
    if (!search.scopes?.length) return undefined;
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of search.scopes) {
      const value = boundIssueFilterText(raw.trim());
      const key = value.toLowerCase();
      if (!value || seen.has(key)) continue;
      seen.add(key);
      normalized.push(value);
      if (normalized.length >= ISSUE_LIST_MAX_SCOPES) break;
    }
    return normalized.length > 0 ? normalized : undefined;
  })();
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
    ...(search.hideProjects?.length
      ? { hideProjects: search.hideProjects.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS) }
      : {}),
    ...(host ? { host } : {}),
    ...(scopes ? { scopes } : {}),
    ...(q ? { q } : {}),
    ...(label?.length ? { label } : {}),
    ...(assignee ? { assignee } : {}),
    ...(search.order ? { order: search.order } : {}),
    ...(search.groupBy ? { groupBy: search.groupBy } : {}),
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
