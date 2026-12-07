import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { listArgsOf } from "./issueList.ts";
import { IssueListPreferences, preferencesOfIssueSearch } from "./issueListPreferences.ts";

const isPreferences = Schema.is(IssueListPreferences);

it.each([
  ["surrogate pair", 199, "😀"],
  ["flag", 198, "🇺🇸"],
  ["joined emoji", 198, "👨‍👩‍👧‍👦"],
] as const)("cuts long issue filters before a %s crossing the limit", (_, length, cluster) => {
  const [q, host, assignee, label] = ["a", "h", "b", "c"].map((letter) => letter.repeat(length));
  const search = {
    status: "open",
    who: "all",
    order: "updated",
    q: `${q}${cluster} rest`,
    host: `${host}${cluster}`,
    assignee: `${assignee}${cluster}`,
    label: [`${label}${cluster}`, cluster.repeat(300)],
  } as const;
  const preferences = preferencesOfIssueSearch(search, []);
  assert.deepStrictEqual(
    { q: preferences.q, host: preferences.host, assignee: preferences.assignee },
    { q, host, assignee },
  );
  assert.strictEqual(preferences.label?.[0], label);
  assert.isTrue(isPreferences(preferences));
  const args = listArgsOf(search);
  assert.deepStrictEqual(
    { query: args.query, host: args.host, assignee: args.assignee, label: args.labels[0] },
    { query: q, host, assignee, label },
  );
});
