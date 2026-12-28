import { describe, expect, it } from "vite-plus/test";
import {
  applyPullRequestFilterChange,
  combinePullRequestFilters,
  parsePullRequestQuery,
  pullRequestMenuFilters,
  typedAuthorsConflict,
} from "./pullRequestQuery.ts";

describe("reading qualifiers out of a typed query", () => {
  it("keeps quoted values whole and separates negation", () => {
    expect(parsePullRequestQuery('label:"needs design" -label:wip Fix the parser')).toEqual({
      text: "Fix the parser",
      filters: { labels: [["needs design"]], excludedLabels: ["wip"] },
    });
    expect(
      ['"fix bug"', '"" docs', 'label:ui "say \\"hi\\"" now', 'role="button"'].map((query) =>
        parsePullRequestQuery(query),
      ),
    ).toEqual([
      { text: "fix bug", filters: {} },
      { text: "docs", filters: {} },
      { text: 'say "hi" now', filters: { labels: [["ui"]] } },
      { text: 'role="button"', filters: {} },
    ]);
  });

  it("makes each label qualifier its own group, so the groups are an AND", () => {
    expect(parsePullRequestQuery("label:bug label:a,b").filters.labels).toEqual([
      ["bug"],
      ["a", "b"],
    ]);
  });

  it("reads the scalar qualifiers in GitHub's own spelling", () => {
    expect(
      parsePullRequestQuery("author:octocat DRAFT:false review:changes_requested status:failure")
        .filters,
    ).toEqual({
      author: "octocat",
      draft: "hide",
      review: "changes-requested",
      checks: "failing",
    });
    expect(parsePullRequestQuery("-draft:true").filters).toEqual({ draft: "hide" });
    expect(
      ["author:@octocat", "author:@me", "author:@@octocat"].map(
        (query) => parsePullRequestQuery(query).filters.author,
      ),
    ).toEqual(["octocat", "@me", "@@octocat"]);
    expect(parsePullRequestQuery("author:@octocat author:OctoCat").filters).toEqual({
      author: "octocat",
    });
    expect(
      ["is:pr is:open is:draft", "-IS:DRAFT", "draft:false is:draft"].map((query) =>
        parsePullRequestQuery(query),
      ),
    ).toEqual([
      { text: "", filters: { draft: "only" } },
      { text: "", filters: { draft: "hide" } },
      { text: "", filters: { draft: "only" } },
    ]);
  });

  // regression: #30131 a query pasted from github.com lists nothing
  it("ignores GitHub's own search qualifiers instead of reading them as labels", () => {
    expect(
      parsePullRequestQuery(
        "is:pr state:open archived:false repo:org/repo org:org user:alice sort:updated-desc -repo:org/fork -state:closed fix",
      ),
    ).toEqual({ text: "fix", filters: {} });
    expect(
      parsePullRequestQuery(
        'assignee:@me review-requested:@me base:main head:feature milestone:"v1.0" -assignee:me -base:main ASSIGNEE:@me fix',
      ),
    ).toEqual({ text: "fix", filters: {} });
    expect(
      parsePullRequestQuery(
        "assignee:@me -base:main author:octocat area:web -area:mobile label:milestone:v1 fix",
      ),
    ).toEqual({
      text: "fix",
      filters: {
        author: "octocat",
        labels: [["area:web"], ["milestone:v1"]],
        excludedLabels: ["area:mobile"],
      },
    });
    expect(parsePullRequestQuery("type:pr is:open bug")).toEqual(
      parsePullRequestQuery("is:pr is:open bug"),
    );
    expect(parsePullRequestQuery("TYPE:PR bug")).toEqual({ text: "bug", filters: {} });
    expect(parsePullRequestQuery("type:bug -type:pr label:type:pr").filters).toEqual({
      labels: [["type:bug"], ["type:pr"]],
      excludedLabels: ["type:pr"],
    });
  });
});

describe("colon-namespaced labels typed as a search", () => {
  it("reads an unknown key as the label it almost always is", () => {
    expect(parsePullRequestQuery("size:XXL").filters.labels).toEqual([["size:XXL"]]);
    expect(parsePullRequestQuery("vouch:trusted").filters.labels).toEqual([["vouch:trusted"]]);
    expect(parsePullRequestQuery("size:XXL").text).toBe("");
  });

  it("keeps Windows drive paths as search text unless explicitly named as labels", () => {
    const path = "C:\\Users\\test\\report.md";
    expect(parsePullRequestQuery(path)).toEqual({ text: path, filters: {} });
    expect(parsePullRequestQuery(`size:S ${path} label:${path}`)).toEqual({
      text: path,
      filters: { labels: [["size:S"], [path]] },
    });
  });

  it("leaves a pasted link alone rather than naming a label after its scheme", () => {
    const parsed = parsePullRequestQuery("https://github.com/pingdotgg/t3code/pull/1");
    expect(parsed.filters.labels).toBeUndefined();
    expect(parsed.text).toBe("https://github.com/pingdotgg/t3code/pull/1");
  });
});

describe("changing a menu filter after typing its qualifier", () => {
  it("replaces or clears a typed author so the menu and request agree", () => {
    const update = applyPullRequestFilterChange("author:alice fix", {}, { author: "bob" });
    expect(update.query).toBe("fix");
    expect({ ...update.filters, ...parsePullRequestQuery(update.query).filters }).toEqual({
      author: "bob",
    });
    expect(
      applyPullRequestFilterChange("author:@me fix", {}, { author: "me", checks: "passing" }),
    ).toEqual({ query: "author:@me fix", filters: { checks: "passing" } });
    expect(applyPullRequestFilterChange("author:@me fix", {}, {})).toEqual({
      query: "fix",
      filters: {},
    });
    expect(
      applyPullRequestFilterChange("author:alice author:bob fix", {}, { author: "me" }),
    ).toEqual({ query: "fix", filters: { author: "me" } });
    expect(
      applyPullRequestFilterChange(
        "author:alice author:bob fix",
        { author: "me" },
        { author: "me" },
      ),
    ).toEqual({ query: "fix", filters: { author: "me" } });
  });

  it("preserves typing that the filter menu has not seen yet", () => {
    expect(
      applyPullRequestFilterChange(
        "author:alice bug",
        {},
        { author: "bob" },
        false,
        "author:alice",
      ),
    ).toEqual({ query: "bug", filters: { author: "bob" } });
    expect(
      applyPullRequestFilterChange(
        "author:bob bug",
        {},
        { author: "alice", checks: "passing" },
        false,
        "author:alice",
      ),
    ).toEqual({ query: "author:bob bug", filters: { checks: "passing" } });
  });

  it("resets a stored author hidden behind conflicting typed authors", () => {
    const menu = { author: "me" };
    const typed = parsePullRequestQuery("author:alice author:bob fix").filters;
    // The menu shows no author here, so Reset is offered only because the typed authors conflict.
    expect(pullRequestMenuFilters(typed, menu).author).toBeUndefined();
    expect(typedAuthorsConflict(typed)).toBe(true);
    expect(typedAuthorsConflict(parsePullRequestQuery("author:alice fix").filters)).toBe(false);
    expect(applyPullRequestFilterChange("author:alice author:bob fix", menu, {})).toEqual({
      query: "author:alice author:bob fix",
      filters: { author: "me" },
    });
    expect(applyPullRequestFilterChange("author:alice author:bob fix", menu, {}, true)).toEqual({
      query: "fix",
      filters: {},
    });
  });

  it("shows typed qualifiers in place of the stored menu values", () => {
    expect(
      pullRequestMenuFilters(
        parsePullRequestQuery("author:alice status:success review:none label:bug fix").filters,
        { author: "bob", checks: "failing", draft: "hide", labels: [["wip"]] },
      ),
    ).toEqual({
      author: "alice",
      checks: "passing",
      review: "none",
      draft: "hide",
      labels: [["wip"]],
    });
    for (const query of ["author:@me", "author:ME", "author:me author:@me"]) {
      expect(pullRequestMenuFilters(parsePullRequestQuery(query).filters, {}).author).toBe("me");
    }
    expect(pullRequestMenuFilters(parsePullRequestQuery("author:OctoCat").filters, {}).author).toBe(
      "OctoCat",
    );
    expect(
      pullRequestMenuFilters(parsePullRequestQuery("author:alice author:bob").filters, {
        author: "me",
      }).author,
    ).toBeUndefined();
  });
});

describe("combining the menu filters with a typed query", () => {
  it("applies typed and picked labels together while typed qualifiers win", () => {
    expect(
      combinePullRequestFilters(
        { labels: [["docs"]], excludedLabels: ["wip"], author: "bob" },
        parsePullRequestQuery("label:bug -label:stale author:alice").filters,
      ),
    ).toEqual({
      labels: [["docs"], ["bug"]],
      excludedLabels: ["wip", "stale"],
      author: "alice",
    });
    expect(combinePullRequestFilters({ draft: "hide" }, {})).toEqual({ draft: "hide" });
    expect(
      combinePullRequestFilters(
        { author: "me" },
        parsePullRequestQuery("author:alice author:bob").filters,
      ),
    ).toStrictEqual({});
  });
});
