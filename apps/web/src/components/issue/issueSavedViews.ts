import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";

import type { SavedView, SavedViewsKind } from "../SavedViewsMenu";
import {
  issueListPreferences,
  IssueListPreferencesSchema,
  type IssueListPreferences,
} from "./issueListPreferences";

export function issueViewMatches(
  view: SavedView<typeof IssueListPreferencesSchema.Type>,
  preferences: IssueListPreferences,
): boolean {
  const key = (value: IssueListPreferences) => {
    const all = issueListPreferences(value);
    // A query view ignores the workspace filters, which stay put beneath it.
    const normalized: Partial<IssueListPreferences> = all.rawQuery
      ? { rawQuery: all.rawQuery, host: all.host, order: all.order }
      : all;
    return JSON.stringify({
      ...normalized,
      label: normalized.label?.toSorted(),
      hideProjects: normalized.hideProjects?.map((pair) => JSON.stringify(pair)).toSorted(),
    });
  };
  return key(issueListPreferences(view.preferences)) === key(preferences);
}

export const ISSUE_SAVED_VIEWS = {
  storageKey: "t3.issues.savedViews",
  schema: Schema.Array(
    Schema.Struct({ ...SavedViewIdentity.fields, preferences: IssueListPreferencesSchema }),
  ),
  empty: [],
  list: "issue",
  placeholder: msg("Issues Assigned to Me"),
  suggestedName: (preferences) => {
    const rawQuery = preferences.rawQuery?.toLowerCase();
    if (rawQuery) {
      if (/(?:^|\s)user:@me(?=\s|$)/.test(rawQuery)) return msg("My repositories");
      if (/(?:^|\s)assignee:@me(?=\s|$)/.test(rawQuery)) return msg("Issues Assigned to Me");
      if (/(?:^|\s)author:@me(?=\s|$)/.test(rawQuery)) return msg("Issues Created by Me");
      if (/(?:^|\s)mentions:@me(?=\s|$)/.test(rawQuery)) return msg("Issues Mentioning Me");
      return "";
    }
    return preferences.who === "assigned" ? msg("Issues Assigned to Me") : "";
  },
  normalize: issueListPreferences,
  matches: issueViewMatches,
} as const satisfies SavedViewsKind<
  IssueListPreferences,
  typeof IssueListPreferencesSchema.Type,
  unknown
>;
