import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import {
  gitHubIssueHosts,
  hasExplicitIssueSort,
  isIncompleteRawQuery,
  issueFilterProjects,
  issueListTargets,
  issuesSearchFromUrl,
  looksLikeGitHubIssueQuery,
  rawQueryCompatibleHost,
  isRawQueryDraftActive,
  mergeGitHubAutocompleteContext,
  nextRawQueryDraft,
  settleRawQueryDraft,
} from "./issuesSearch.logic";

describe("issuesSearchFromUrl", () => {
  it("replaces a malformed filter instead of letting the raw value through", () => {
    // The router lays the validated keys over the raw search, so a key left out keeps its raw value.
    const raw = { label: true, order: "oldest", assignee: "   ", host: true };
    const search = { ...raw, ...issuesSearchFromUrl(raw) };
    expect(search.host).toBeUndefined();
    expect(search.label).toBeUndefined();
    expect(search.assignee).toBeUndefined();
    expect(search.order).toBeUndefined();
    expect(issuesSearchFromUrl({ label: "bug" }).label).toEqual(["bug"]);
    expect(issuesSearchFromUrl({ label: ["bug", " ui "], order: "created" })).toMatchObject({
      label: ["bug", "ui"],
      order: "created",
    });
    expect(
      issuesSearchFromUrl({ hideProjects: [["env", "web"], ["env"], "api", ["env", 3]] })
        .hideProjects,
    ).toEqual([
      ["env", "web"],
      ["env", "3"],
    ]);
  });

  it("cuts a long search before an emoji the limit would split", () => {
    expect(issuesSearchFromUrl({ q: `${"a".repeat(199)}😀 rest` }).q).toBe("a".repeat(199));
  });

  it("reads rawQuery up to 500 characters without splitting a surrogate pair", () => {
    const query = "is:issue state:open archived:false user:octocat sort:updated-desc";
    expect(issuesSearchFromUrl({ rawQuery: `  ${query}  ` }).rawQuery).toBe(query);
    expect(issuesSearchFromUrl({ rawQuery: `${"a".repeat(499)}😀` }).rawQuery).toBe(
      "a".repeat(499),
    );
  });
});

describe("raw GitHub query helpers", () => {
  it("detects qualifiers, explicit sort, unfinished qualifiers, and compatible hosts", () => {
    const query = "is:issue state:open archived:false user:octocat sort:updated-desc";
    expect(looksLikeGitHubIssueQuery(query)).toBe(true);
    expect(looksLikeGitHubIssueQuery("org:acme -label:wontfix")).toBe(true);
    expect(looksLikeGitHubIssueQuery("plain text bug report")).toBe(false);
    expect(hasExplicitIssueSort(query)).toBe(true);
    expect(hasExplicitIssueSort("org:acme is:open")).toBe(false);
    expect(isIncompleteRawQuery("is:issue org:")).toBe(true);
    expect(isIncompleteRawQuery("-label: is:open")).toBe(true);
    expect(isIncompleteRawQuery("(org:acme OR org:)")).toBe(true);
    expect(isIncompleteRawQuery("is:issue org:acme")).toBe(false);
    expect(isIncompleteRawQuery('"foo error: x"')).toBe(false);
    expect(isIncompleteRawQuery('"in label: x" org:')).toBe(true);
    expect(isIncompleteRawQuery("TypeError: undefined")).toBe(false);
    expect(hasExplicitIssueSort('"array sort:asc" org:acme')).toBe(false);

    const trackers = [
      { host: "github.com", capabilities: { rawQuery: true } as never },
      { host: "linear.app", capabilities: { rawQuery: false } as never },
      { host: "ghe.example.com", capabilities: { rawQuery: false } as never },
      { host: "ghe.example.com", capabilities: { rawQuery: true } as never },
    ];
    expect(rawQueryCompatibleHost("linear.app", trackers)).toBeUndefined();
    expect(rawQueryCompatibleHost("github.com", trackers)).toBe("github.com");
    expect(rawQueryCompatibleHost("ghe.example.com", trackers)).toBe("ghe.example.com");
    expect(rawQueryCompatibleHost("unknown.example.com", trackers)).toBe("unknown.example.com");

    const project = (provider: string, host: string) =>
      ({
        repositoryIdentity: {
          canonicalKey: `${host}/acme/web`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${host}/acme/web.git`,
          },
          provider,
          owner: "acme",
          name: "web",
          displayName: "acme/web",
        },
      }) as unknown as EnvironmentProject;
    const hosts = gitHubIssueHosts([
      project("github", "github.com"),
      project("gitlab", "gitlab.com"),
      { repositoryIdentity: null },
    ]);
    expect([...hosts]).toEqual(["github.com"]);
  });
});

describe("raw query draft", () => {
  it("survives its own navigations settling late, and yields to any other", () => {
    let draft = nextRawQueryDraft(null, "a", "ab", { target: "ab" });
    draft = nextRawQueryDraft(draft, "a", "abc", { target: "abc" });
    draft = nextRawQueryDraft(draft, "a", "abc org:", "keep");
    for (const passing of ["a", "ab", "abc"]) {
      expect(isRawQueryDraftActive(draft, passing)).toBe(true);
    }
    expect(isRawQueryDraftActive(draft, "other")).toBe(false);
    // Back to an earlier query after everything settled shows that query.
    const settled = settleRawQueryDraft(draft, "abc");
    expect(isRawQueryDraftActive(settled, "abc")).toBe(true);
    expect(isRawQueryDraftActive(settled, "ab")).toBe(false);
    // Navigating externally discards the draft so returning later does not resurrect it.
    expect(settleRawQueryDraft(settled, "other")).toBeNull();
  });
});

describe("mergeGitHubAutocompleteContext", () => {
  it("does not grow when the same page is remembered again", () => {
    const seen = {
      repos: ["acme/web"],
      owners: ["acme"],
      users: ["alice"],
      labels: [{ name: "bug", color: "ff0000" }],
    };
    const again = {
      ...seen,
      repos: ["Acme/Web", "acme/api"],
      labels: [{ name: "Bug", color: null }],
    };
    const merged = mergeGitHubAutocompleteContext(again, seen);
    expect(merged).toEqual({ ...seen, repos: ["acme/web", "acme/api"] });
    expect(mergeGitHubAutocompleteContext(merged, seen)).toEqual(merged);
  });
});

describe("issueListTargets", () => {
  it("keeps every environment when a rawQuery is active even if projects are hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const projects = [{ environmentId: laptop, id: ProjectId.make("web") }];
    const hidden = [[laptop, ProjectId.make("web")]] as const;
    const input = { state: "all", rawQuery: "user:octocat is:open" } as const;
    expect(issueListTargets([laptop], projects, hidden, input)).toEqual([
      { environmentId: laptop, input },
    ]);
  });

  it("leaves hidden projects out and skips an environment with every project hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const projects = [
      { environmentId: laptop, id: ProjectId.make("web") },
      { environmentId: laptop, id: ProjectId.make("api") },
      { environmentId: vps, id: ProjectId.make("docs") },
    ];
    const input = { state: "open" } as const;
    const hidden = [
      [laptop, ProjectId.make("api")],
      [laptop, ProjectId.make("removed")],
      [vps, ProjectId.make("docs")],
    ] as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api"] } },
    ]);
    // Before the project list loads, the saved choice still leaves its projects out.
    expect(issueListTargets([laptop, vps], [], hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api", "removed"] } },
      { environmentId: vps, input: { state: "open", excludeProjectIds: ["docs"] } },
    ]);
    expect(issueListTargets([laptop, vps], projects, undefined, input)).toEqual([
      { environmentId: laptop, input },
      { environmentId: vps, input },
    ]);
  });
});

describe("issueFilterProjects", () => {
  it("keeps every project, scratch ones too, as its own choice", () => {
    const environmentId = EnvironmentId.make("env");
    const project = (id: string, isScratch = false) =>
      ({
        id: ProjectId.make(id),
        environmentId,
        title: "t3code",
        workspaceRoot: `/work/${id}`,
        repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
        isScratch,
      }) as unknown as EnvironmentProject;
    const choices = issueFilterProjects(
      [project("main"), project("worktree"), project("scratch", true)],
      new Map([[environmentId, "laptop"]]),
    );
    expect(choices.map((choice) => [choice.id, choice.title])).toEqual([
      ["main", "t3code · laptop · /work/main"],
      ["scratch", "t3code · laptop · /work/scratch"],
      ["worktree", "t3code · laptop · /work/worktree"],
    ]);
  });
});
