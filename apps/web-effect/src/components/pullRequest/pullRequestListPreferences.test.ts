import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { PullRequestListPreferences, preferencesOfSearch } from "./pullRequestListPreferences.ts";

const isPreferences = Schema.is(PullRequestListPreferences);

it.each([
  ["surrogate pair", 199, "😀"],
  ["flag", 198, "🇺🇸"],
  ["joined emoji", 198, "👨‍👩‍👧‍👦"],
] as const)(
  "saves a long search, host, author, and label cut before a %s crossing the limit",
  (_, length, cluster) => {
    const [q, host, author, label] = ["a", "h", "b", "c"].map((letter) => letter.repeat(length));
    const preferences = preferencesOfSearch({
      state: "open",
      involvement: "all",
      sort: "ready",
      draft: "all",
      review: "all",
      checks: "all",
      q: `${q}${cluster} rest`,
      host: `${host}${cluster}`,
      author: `${author}${cluster}`,
      labels: [`${label}${cluster}`],
    });
    assert.deepStrictEqual(
      {
        q: preferences.q,
        host: preferences.host,
        author: preferences.author,
        labels: preferences.labels,
      },
      { q, host, author, labels: [label] },
    );
    assert.isTrue(isPreferences(preferences));
  },
);
