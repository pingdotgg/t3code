import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { readIssueListPreferences } from "./issueListPreferences";
import {
  issueAccountFromUrl,
  issueAccountToUrl,
  issueListTargets,
  issuesSearchFromUrl,
} from "./issuesSearch.logic";

describe("issuesSearchFromUrl", () => {
  it("defaults to open issues assigned to me and keeps explicit involvement filters", () => {
    const defaults = { who: "assigned", status: "open" };
    expect(issuesSearchFromUrl({})).toMatchObject(defaults);
    expect(readIssueListPreferences()).toEqual(defaults);
    expect(issuesSearchFromUrl({ who: "invalid" }).who).toBe("assigned");
    expect(issuesSearchFromUrl({ assignee: "alice" })).toMatchObject({
      who: "all",
      assignee: "alice",
    });
    for (const who of ["all", "assigned", "authored", "mentioned"] as const) {
      expect(issuesSearchFromUrl({ who, assignee: "alice" }).who).toBe(who);
    }
  });

  it("keeps the selected issue's account, telling the first account from none", () => {
    expect(issuesSearchFromUrl({ selectedAccountId: "_" }).selectedAccountId).toBe("_");
    expect(issuesSearchFromUrl({ selectedAccountId: "second" }).selectedAccountId).toBe("second");
    expect(issuesSearchFromUrl({}).selectedAccountId).toBeUndefined();
    // Not an account id: dropped rather than resolved through some other account.
    expect(issuesSearchFromUrl({ selectedAccountId: "Bad Id" }).selectedAccountId).toBeUndefined();
    for (const accountId of [undefined, null, "second"] as const) {
      expect(issueAccountFromUrl(issueAccountToUrl(accountId))).toBe(accountId);
    }
  });
});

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
