import { describe, expect, it } from "vite-plus/test";
import {
  applyPullRequestFilterChange,
  combinePullRequestFilters,
  parsePullRequestQuery,
  pullRequestMenuFilters,
} from "./pullRequestQuery.ts";

describe("reading qualifiers out of a typed query", () => {
  it("keeps quoted values whole and separates negation", () => {
    expect(parsePullRequestQuery('label:"needs design" -label:wip Fix the parser')).toEqual({
      text: "Fix the parser",
      filters: { labels: [["needs design"]], excludedLabels: ["wip"] },
    });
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
  });

  it("keeps OR label groups in the query when labels change", () => {
    expect(
      applyPullRequestFilterChange(
        'fix label:bug,"needs design" label:ready',
        {},
        { labels: [["bug", "needs design"]] },
      ),
    ).toEqual({ query: 'fix label:bug,"needs design"', filters: {} });
    expect(
      applyPullRequestFilterChange(
        "label:bug,ui label:ready",
        {},
        { labels: [["bug"], ["ready"]] },
      ),
    ).toEqual({ query: "", filters: { labels: [["bug"], ["ready"]] } });
    expect(
      applyPullRequestFilterChange("label:bug,ui", {}, { labels: [["bug", "ui"], ['a" b']] }),
    ).toEqual({ query: "label:bug,ui", filters: { labels: [['a" b']] } });
  });

  it("moves typed labels into the menu when one is removed, without duplicating the rest", () => {
    expect(
      applyPullRequestFilterChange(
        "label:bug label:ui author:Ana fix",
        { labels: [["wip"]] },
        {
          author: "ana",
          labels: [["ui"]],
        },
      ),
    ).toEqual({ query: "author:Ana fix", filters: { labels: [["ui"]] } });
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
      labels: [["wip"], ["bug"]],
    });
    for (const query of ["author:@me", "author:ME", "author:me author:@me"]) {
      expect(pullRequestMenuFilters(parsePullRequestQuery(query).filters, {}).author).toBe("me");
    }
    expect(pullRequestMenuFilters(parsePullRequestQuery("author:OctoCat").filters, {}).author).toBe(
      "OctoCat",
    );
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
  });
});
