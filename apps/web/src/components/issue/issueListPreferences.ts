import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  IssueInvolvement,
  IssueListState,
  ProjectId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

/**
 * What the issues page remembers between visits; the selection in the URL is not part of it.
 * `who` and `status` rather than `involvement` and `state`: the router merges every route's
 * search into one type for `navigate`, and sharing the pull-request page's key names would widen
 * its own literal unions with this page's values.
 */
export type IssuePageView = "list" | "board" | "graph";
export type IssueClarityFilter = "needs-clarification" | "ready" | "blocked";

export interface IssueListPreferences {
  readonly who: IssueInvolvement;
  readonly status: IssueListState;
  /** Projects left out of the list, so a project added later shows. */
  readonly hideProjects?: ReadonlyArray<readonly [EnvironmentId, ProjectId]> | undefined;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  /** `label`, `assignee` and `order` for the same reason: the pull-request page has `labels` and `sort`. */
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
  /** Absent means `list`, keeping older URLs and saved views compatible. */
  readonly view?: Exclude<IssuePageView, "list"> | undefined;
  readonly clarity?: IssueClarityFilter | undefined;
}

const DEFAULT_ISSUE_LIST_PREFERENCES = {
  who: "all",
  status: "open",
} as const satisfies IssueListPreferences;

const STORAGE_KEY = "t3.issues.preferences";

const TEXT_MAX = 200;
const LABELS_MAX = 20;
const BoundedPreference = Schema.String.check(Schema.isMaxLength(TEXT_MAX));
const bounded = (value: string) =>
  value.slice(0, splitsSurrogatePair(value, TEXT_MAX) ? TEXT_MAX - 1 : TEXT_MAX);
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
  label: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(LABELS_MAX))),
  assignee: Schema.optional(BoundedPreference),
  order: Schema.optional(Schema.Literal("created")),
  view: Schema.optional(Schema.Literals(["board", "graph"])),
  clarity: Schema.optional(Schema.Literals(["needs-clarification", "ready", "blocked"])),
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
  readonly label?: ReadonlyArray<string> | undefined;
  readonly assignee?: string | undefined;
  readonly order?: "created" | undefined;
  readonly view?: Exclude<IssuePageView, "list"> | undefined;
  readonly clarity?: IssueClarityFilter | undefined;
}): IssueListPreferences {
  return {
    who: search.who,
    status: search.status,
    ...(search.hideProjects?.length
      ? { hideProjects: search.hideProjects.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS) }
      : {}),
    ...(search.host ? { host: bounded(search.host) } : {}),
    ...(search.q ? { q: bounded(search.q) } : {}),
    ...(search.label?.length ? { label: search.label.slice(0, LABELS_MAX).map(bounded) } : {}),
    ...(search.assignee ? { assignee: bounded(search.assignee) } : {}),
    ...(search.order ? { order: search.order } : {}),
    ...(search.view ? { view: search.view } : {}),
    ...(search.clarity ? { clarity: search.clarity } : {}),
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
