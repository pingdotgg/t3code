import { describe, expect, it } from "vite-plus/test";

import { gitHubReferenceAutolinks } from "./referenceAutolinks.ts";

const repositoryUrl = "https://github.com/team/repo";
const linked = (text: string) =>
  gitHubReferenceAutolinks(text, repositoryUrl).map(({ label, url, kind }) => [label, url, kind]);

describe("gitHubReferenceAutolinks", () => {
  it("links references, cross-repository references, commits and mentions", () => {
    expect(
      linked(
        "Closes #123, fixes other/project#9; other#4 @julius @team/mobile abc1234 other/project@abcdef1 deadbeef@cafebabe GH-26 gh-27",
      ),
    ).toEqual([
      ["#123", "https://github.com/team/repo/issues/123", "reference"],
      ["other/project#9", "https://github.com/other/project/issues/9", "reference"],
      ["other#4", "https://github.com/other/repo/issues/4", "reference"],
      ["@julius", "https://github.com/julius", "mention"],
      ["@team/mobile", "https://github.com/orgs/team/teams/mobile", "mention"],
      ["abc1234", "https://github.com/team/repo/commit/abc1234", "commit"],
      ["other/project@abcdef1", "https://github.com/other/project/commit/abcdef1", "commit"],
      ["deadbeef@cafebab", "https://github.com/deadbeef/repo/commit/cafebabe", "commit"],
      ["GH-26", "https://github.com/team/repo/issues/26", "reference"],
      ["gh-27", "https://github.com/team/repo/issues/27", "reference"],
    ]);
  });

  it("shows a full SHA by its first seven characters", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(linked(`Reverts ${sha}.`)).toEqual([
      ["0123456", `https://github.com/team/repo/commit/${sha}`, "commit"],
    ]);
  });

  it("leaves URLs, escapes, emails, decorators, package scopes, words, plain numbers, hex colors and hex-prefixed tokens alone", () => {
    expect(
      linked(
        String.raw`https://example.com/#123 user@example.com renovate[bot]@users.noreply.github.com @pytest.mark.skip @angular/* deadbeef@example.com \#123 1234567 issue#x a#1b #1a2b3c4d #000000cc #ff00aa80 #deadbeef 550e8400-e29b-41d4-a716-446655440000 deadbeef.png deadbeef.1 abcdef01/index.ts abcdef01\index.ts deadbeef-rc1 other@deadbeef.png other@deadbeef-rc1 other/project@deadbeef.png deadbeef@deadbeef-rc1 deadbeef..cafebabe deadbeef...cafebabe deadbeef..HEAD HIGH-5 gh-pages GH-0 GH-26x xGH-31`,
      ),
    ).toEqual([]);
  });

  it("links commits followed by sentence punctuation", () => {
    expect(
      linked("Fixed in abcdef1. (see abcdef2). Fixed in abcdef3... other/project@abcdef7."),
    ).toEqual([
      ["abcdef1", "https://github.com/team/repo/commit/abcdef1", "commit"],
      ["abcdef2", "https://github.com/team/repo/commit/abcdef2", "commit"],
      ["abcdef3", "https://github.com/team/repo/commit/abcdef3", "commit"],
      ["other/project@abcdef7", "https://github.com/other/project/commit/abcdef7", "commit"],
    ]);
  });

  it("scans long runs of periods and dashes in linear time", () => {
    expect(linked(`${".".repeat(50_000)} ${".-".repeat(25_000)} #1`)).toEqual([
      ["#1", "https://github.com/team/repo/issues/1", "reference"],
    ]);
  });

  it("links references that follow punctuation", () => {
    expect(linked("(#5), owner.name/repo-x#3")).toEqual([
      ["#5", "https://github.com/team/repo/issues/5", "reference"],
      ["owner.name/repo-x#3", "https://github.com/owner.name/repo-x/issues/3", "reference"],
    ]);
  });

  it("links against the repository's own host", () => {
    expect(
      gitHubReferenceAutolinks("See #5", "https://ghe.example.com/acme/web").map(({ url }) => url),
    ).toEqual(["https://ghe.example.com/acme/web/issues/5"]);
  });
});
