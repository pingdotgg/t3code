import { describe, expect, it } from "@effect/vitest";

import { newerRelease, releasesFromFeed } from "./environmentUpdate.logic.ts";

describe("releasesFromFeed", () => {
  it("reads release tags from GitHub's Atom feed in order", () => {
    const feed = [
      "<entry><id>tag:github.com,2008:Repository/123/v0.0.30-nightly.20261126.1</id></entry>",
      "<entry><id>tag:github.com,2008:Repository/123/v0.0.29</id></entry>",
    ].join("");
    expect(releasesFromFeed(feed)).toEqual([
      { tag_name: "v0.0.30-nightly.20261126.1" },
      { tag_name: "v0.0.29" },
    ]);
  });
});

describe("newerRelease", () => {
  it.each([
    ["offers a newer release on the same channel", "0.0.28", [{ tag_name: "v0.0.29" }], "0.0.29"],
    ["is null when already on the newest release", "0.0.29", [{ tag_name: "v0.0.29" }], null],
    ["skips other channels", "0.0.28", [{ tag_name: "v0.0.30-nightly.20261126.1" }], undefined],
    ["skips drafts", "0.0.28", [{ tag_name: "v0.0.29", draft: true }], undefined],
    [
      "skips non-nightly/non-preview prerelease tags and GitHub prereleases on stable",
      "0.0.28",
      [
        { tag_name: "v0.0.30-pr.12345.1" },
        { tag_name: "v0.0.30-rc.1" },
        { tag_name: "v0.0.30", prerelease: true },
        { tag_name: "v0.0.29", prerelease: false },
      ],
      "0.0.29",
    ],
  ])("%s", (_name, current, releases, expected) => {
    expect(newerRelease(current, releases)).toBe(expected);
  });
});
