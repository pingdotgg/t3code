import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerConnection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerPick,
  issueTrackerBindingFor,
  issueTrackerSubScopeOptions,
} from "./issueTrackers.ts";

describe("boundIssueTrackerPick", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerPick(second, binding).scopes).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerPick({ tracker }, binding).scopes).toEqual([]);
  });

  it("preserves, deduplicates, and prunes Linear project sub-scopes across team changes", () => {
    const trackerKind = IssueTrackerKind.make("linear");
    const connection: IssueTrackerConnection = {
      tracker: trackerKind,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      subScopeNoun: "project",
      credential: { label: "Personal API key", helpUrl: null },
      connected: true,
      account: "user",
      detail: null,
      scopes: [
        {
          key: "ENG",
          name: "Engineering",
          subScopes: [
            { key: "p_web", name: "Web" },
            { key: "p_shared", name: "Shared" },
          ],
        },
        {
          key: "OPS",
          name: "Operations",
          subScopes: [
            { key: "p_infra", name: "Infra" },
            { key: "p_shared", name: "Shared" },
          ],
        },
      ],
    };

    const withProjects = issueTrackerBindingFor(
      connection,
      ["ENG"],
      ["ENG"],
      [],
      ["p_web", "p_shared"],
    );
    expect(withProjects).toEqual({
      tracker: trackerKind,
      scope: "ENG",
      subScopes: ["p_web", "p_shared"],
    });
    expect(boundIssueTrackerPick(connection, withProjects ?? undefined).subScopes).toEqual([
      "p_web",
      "p_shared",
    ]);

    // Adding a team never prunes existing sub-scopes even if partial discovery omitted that team.
    expect(issueTrackerBindingFor(connection, ["OPS"], ["OPS", "QA"], ["p_web"])).toEqual({
      tracker: trackerKind,
      scope: "OPS",
      additionalScopes: ["QA"],
      subScopes: ["p_web"],
    });

    // Switching from ENG to OPS prunes ENG-only p_web while keeping shared p_shared.
    const switched = issueTrackerBindingFor(connection, ["ENG"], ["OPS"], ["p_web", "p_shared"]);
    expect(switched).toEqual({
      tracker: trackerKind,
      scope: "OPS",
      subScopes: ["p_shared"],
    });

    // Clearing sub-scopes sends an explicit empty array so the server clears instead of preserving.
    expect(issueTrackerBindingFor(connection, ["ENG"], ["ENG"], ["p_web"], [])).toEqual({
      tracker: trackerKind,
      scope: "ENG",
      subScopes: [],
    });

    // Selecting only a project on an additional team (even alongside an unlisted/archived id)
    // promotes that team to primary so default filing remains reachable; purely unlisted ids keep order.
    expect(
      issueTrackerBindingFor(connection, ["ENG", "OPS"], ["ENG", "OPS"], [], ["p_infra"]),
    ).toEqual({
      tracker: trackerKind,
      scope: "OPS",
      additionalScopes: ["ENG"],
      subScopes: ["p_infra"],
    });
    expect(
      issueTrackerBindingFor(
        connection,
        ["ENG", "OPS"],
        ["ENG", "OPS"],
        ["p_archived"],
        ["p_archived", "p_infra"],
      ),
    ).toEqual({
      tracker: trackerKind,
      scope: "OPS",
      additionalScopes: ["ENG"],
      subScopes: ["p_archived", "p_infra"],
    });
    expect(
      issueTrackerBindingFor(connection, ["ENG", "OPS"], ["ENG", "OPS"], [], ["p_archived"]),
    ).toEqual({
      tracker: trackerKind,
      scope: "ENG",
      additionalScopes: ["OPS"],
      subScopes: ["p_archived"],
    });

    // Multi-team options deduplicate shared projects and retain archived/unlisted bound ids.
    expect(
      issueTrackerSubScopeOptions(connection, ["ENG", "OPS"], ["p_archived"]).map((opt) => [
        opt.key,
        opt.name,
      ]),
    ).toEqual([
      ["p_infra", "Infra"],
      ["p_shared", "Shared"],
      ["p_web", "Web"],
      ["p_archived", "p_archived"],
    ]);
  });
});
