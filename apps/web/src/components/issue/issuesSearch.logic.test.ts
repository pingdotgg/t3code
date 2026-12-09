import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListProjectError,
} from "@t3tools/contracts";

import {
  filterIssuePage,
  issueListTargets,
  issuesFiltersExcludeEveryTracker,
  issuesSearchFromUrl,
} from "./issuesSearch.logic";
import { issueListPreferences } from "./issueListPreferences";
import {
  issueSourcePresence,
  issueSourceOptionState,
  issueSourcesSettled,
} from "./IssueSourceToggle";
import type { HeldIssuePage } from "@t3tools/client-runtime/issue-list";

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
    expect(issueListPreferences({ who: "all", status: "open", source: "linear" }).source).toBe(
      "linear",
    );
    expect(issueListPreferences({ who: "all", status: "open", source: "all" }).source).toBe(
      undefined,
    );
    expect(issueListPreferences({ who: "all", status: "open", source: "gitlab" }).source).toBe(
      undefined,
    );
    expect(
      issueListPreferences({ who: "all", status: "open", source: "unsupported-kind" }).source,
    ).toBe(undefined);
    expect(issueListPreferences({ who: "all", status: "open" }).source).toBe(undefined);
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

  it("marks every kind unknown when a connections read failed", () => {
    const presence = issueSourcePresence(
      [],
      new Map<EnvironmentId, false>([[environmentId, false]]),
    );
    expect([...presence.unread].sort()).toEqual(["github", "jira", "linear"]);
    expect(presence.connected.size).toBe(0);
  });

  it("reads an unread kind with no issues as unchecked, not absent", () => {
    const presence = issueSourcePresence(
      [],
      new Map<EnvironmentId, false>([[environmentId, false]]),
    );
    expect(issueSourceOptionState("jira", presence, true)).toEqual({
      live: false,
      state: "unchecked",
    });
  });

  it("keeps an unread kind live when the listing reports it", () => {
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
      new Map<EnvironmentId, false>([[environmentId, false]]),
    );
    expect(issueSourceOptionState("github", presence, true)).toEqual({ live: true });
    // A failed read settles, so a kind it does not list is not merely not-read-yet.
    expect(issueSourceOptionState("linear", presence, true)).toEqual({
      live: false,
      state: "unchecked",
    });
  });

  it("marks every kind unknown when the listing itself failed", () => {
    const presence = issueSourcePresence([], new Map([connection("jira", true, true)]), true);
    expect([...presence.unread].sort()).toEqual(["github", "jira", "linear"]);
    // A failed listing settles, so a kind without an issue reads unchecked, never absent.
    expect(issueSourceOptionState("jira", presence, true)).toEqual({
      live: false,
      state: "unchecked",
    });
  });

  it("reads a settled absent kind without a failed read as absent", () => {
    const presence = issueSourcePresence([], new Map([connection("jira", true, true)]));
    expect(issueSourceOptionState("linear", presence, true)).toEqual({
      live: false,
      state: "absent",
    });
    // Until the readings settle, every kind stays live so absence is not read too early.
    expect(issueSourceOptionState("linear", presence, false)).toEqual({ live: true });
  });

  it("settles a failed connections read but not a pending one", () => {
    const env = EnvironmentId.make("env-2");
    const failed = new Map<EnvironmentId, false>([[env, false]]);
    const pending = new Map<EnvironmentId, null>([[env, null]]);
    expect(issueSourcesSettled(false, failed)).toBe(true);
    expect(issueSourcesSettled(true, failed)).toBe(false);
    expect(issueSourcesSettled(false, pending)).toBe(false);
    expect(issueSourcesSettled(false, new Map())).toBe(true);
  });
});

describe("filterIssuePage error filtering", () => {
  const environmentId = EnvironmentId.make("env-1");
  const githubError: IssueListProjectError = {
    projectId: ProjectId.make("project-1"),
    projectTitle: "repo",
    message: "GitHub says no",
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
  };
  const page = (
    errors: ReadonlyArray<IssueListProjectError>,
    scopesKnown: boolean,
  ): HeldIssuePage => ({
    list: "",
    answer: {
      viewers: {},
      trackers: [],
      entries: [],
      errors,
      nextCursors: {},
      ...(scopesKnown
        ? {
            scopes: [
              {
                projectId: ProjectId.make("project-1"),
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "owner/repo",
              },
              {
                projectId: ProjectId.make("project-1"),
                tracker: IssueTrackerKind.make("linear"),
                host: "linear.app",
                scope: "ENG",
              },
            ],
          }
        : {}),
    },
    entries: [],
    errors,
    moreErrors: [],
    nextCursors: {},
    moreFailure: null,
    moreFailures: {},
    moreFailed: false,
    depth: {},
    rereading: null,
  });
  const hidden = new Set<string>();
  const filter = (
    page: HeldIssuePage,
    source: "github" | "linear" | undefined,
  ): ReadonlyArray<IssueListProjectError> =>
    filterIssuePage(page, { environmentId, source, hiddenProjects: hidden }).errors;

  it("hides a GitHub error when Linear is the chosen source", () => {
    expect(filter(page([githubError], true), "linear")).toEqual([]);
  });

  it("shows the error's own tracker under the chosen source", () => {
    expect(filter(page([githubError], true), "github")).toEqual([githubError]);
  });

  it("keeps a Linear error from a server that predates tracker identities", () => {
    const unidentified = {
      projectId: ProjectId.make("project-1"),
      projectTitle: "repo",
      message: "old",
    };
    const held = page([unidentified], false);
    expect(filter(held, "linear")).toEqual([unidentified]);
  });
});

describe("issuesFiltersExcludeEveryTracker", () => {
  const environmentId = EnvironmentId.make("env-1");
  const tracker = {
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    projectCount: 1,
    capabilities: null,
    configured: true,
    detail: null,
  };
  const emptyPage: HeldIssuePage = {
    list: "",
    answer: { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {} },
    entries: [],
    errors: [],
    moreErrors: [],
    nextCursors: {},
    moreFailure: null,
    moreFailures: {},
    moreFailed: false,
    depth: {},
    rereading: null,
  };
  const withTracker = {
    ...emptyPage,
    answer: { ...emptyPage.answer, trackers: [tracker] },
  };
  const noFilters = { source: undefined, host: undefined };

  it("is false without a source or host filter, even when trackers are named", () => {
    expect(
      issuesFiltersExcludeEveryTracker(new Map([[environmentId, withTracker]]), noFilters),
    ).toBe(false);
  });

  it("is false under a filter when the listing named no tracker", () => {
    expect(
      issuesFiltersExcludeEveryTracker(new Map([[environmentId, emptyPage]]), {
        source: "linear",
        host: undefined,
      }),
    ).toBe(false);
  });

  it("is true when a source or host filter is on and trackers are named", () => {
    const held = new Map([[environmentId, withTracker]]);
    expect(issuesFiltersExcludeEveryTracker(held, { source: "linear", host: undefined })).toBe(
      true,
    );
    expect(issuesFiltersExcludeEveryTracker(held, { source: undefined, host: "github.com" })).toBe(
      true,
    );
  });

  it("reads any environment's trackers", () => {
    const other = EnvironmentId.make("env-2");
    expect(
      issuesFiltersExcludeEveryTracker(
        new Map([
          [environmentId, emptyPage],
          [other, withTracker],
        ]),
        { source: "github", host: undefined },
      ),
    ).toBe(true);
  });
});
