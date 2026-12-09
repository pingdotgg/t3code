import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";

import { issueListTargets, issuesSearchFromUrl } from "./issuesSearch.logic";
import { issueListPreferences } from "./issueListPreferences";
import { issueSourcePresence } from "./IssueSourceToggle";

describe("issueListTargets", () => {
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

describe("issuesSearchFromUrl", () => {
  it("reads a listed tracker kind as the source and drops anything else", () => {
    expect(issuesSearchFromUrl({ source: "linear" }).source).toBe("linear");
    expect(issuesSearchFromUrl({ source: "GitHub" }).source).toBeUndefined();
    expect(issuesSearchFromUrl({ source: "not a kind!" }).source).toBeUndefined();
    expect(issuesSearchFromUrl({}).source).toBeUndefined();
  });

  it("rejects the All sentinel and kinds the source toggle does not list", () => {
    expect(issuesSearchFromUrl({ source: "all" }).source).toBeUndefined();
    expect(issuesSearchFromUrl({ source: "gitlab" }).source).toBeUndefined();
    expect(issuesSearchFromUrl({ source: "jira" }).source).toBe("jira");
  });
});

describe("issueListPreferences source validation", () => {
  it("keeps only a kind the source toggle lists", () => {
    expect(issueListPreferences({ who: "all", status: "open", source: "github" }).source).toBe(
      "github",
    );
    expect(issueListPreferences({ who: "all", status: "open", source: "all" }).source).toBe(
      undefined,
    );
    expect(issueListPreferences({ who: "all", status: "open", source: "gitlab" }).source).toBe(
      undefined,
    );
    expect(issueListPreferences({ who: "all", status: "open" }).source).toBe(undefined);
  });

  it("reads stored preferences and drops a source the schema rejects", () => {
    expect(issueListPreferences({ who: "all", status: "open", source: "linear" }).source).toBe(
      "linear",
    );
    expect(
      issueListPreferences({ who: "all", status: "open", source: "unsupported-kind" }).source,
    ).toBe(undefined);
  });
});

describe("issueSourcePresence", () => {
  const environmentId = EnvironmentId.make("env-1");
  const github = IssueTrackerKind.make("github");
  const connection = (kind: "linear" | "jira", connected: boolean, bound: boolean) => {
    const tracker = IssueTrackerKind.make(kind);
    return [
      environmentId,
      {
        trackers: [
          {
            tracker,
            accountId: undefined,
            connected,
            account: connected ? "me@example.com" : null,
            detail: null,
            workspace: "example",
            host: `${kind}.example.com`,
            scopes: [],
            credential: { label: "key", helpUrl: null },
            displayName: kind,
            scopeNoun: "team",
          },
        ],
        accounts: [],
        bindings: bound ? { [ProjectId.make("web")]: { tracker, scope: "ENG" } } : {},
        accountBindings: {},
      },
    ] as const;
  };

  it("lists the kinds the listing reports and marks connected standalone trackers", () => {
    const presence = issueSourcePresence(
      [
        {
          tracker: github,
          host: "github.com",
          projectCount: 1,
          capabilities: null,
          configured: true,
          detail: null,
        },
      ],
      new Map([connection("linear", true, true)]),
    );
    expect([...presence.kinds]).toEqual(["github"]);
    expect(presence.connected.has("linear")).toBe(true);
    expect(presence.unbound.has("linear")).toBe(false);
  });

  it("marks a connected tracker no project is bound to", () => {
    const presence = issueSourcePresence([], new Map([connection("jira", true, false)]));
    expect(presence.connected.has("jira")).toBe(true);
    expect(presence.unbound.has("jira")).toBe(true);
  });

  it("does not mark a tracker whose credential was refused", () => {
    const presence = issueSourcePresence([], new Map([connection("jira", false, false)]));
    expect(presence.connected.has("jira")).toBe(false);
    expect(presence.unbound.has("jira")).toBe(false);
  });
});
