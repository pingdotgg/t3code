import type { IssueDetail, IssueState, ThreadIssueLink } from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import {
  issueChoiceLabels,
  issueDisplayKey,
  issueKeyIncludesScope,
  issueWriteAccess,
} from "./issuePresentation.ts";

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: { writable?: boolean; setState?: boolean; states?: typeof workflow }) {
  return {
    writable: overrides.writable ?? true,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: {},
    viewerPermissions: { setState: overrides.setState ?? true },
  } as unknown as IssueDetail;
}

function linkedIssue(
  fields: Pick<ThreadIssueLink, "scope" | "displayKey" | "title">,
): ThreadIssueLink {
  return fields as ThreadIssueLink;
}

describe("issueKeyIncludesScope", () => {
  it("matches tracker keys against scopes case-insensitively on a hyphen boundary", () => {
    expect(issueKeyIncludesScope({ scope: "ENG", displayKey: "ENG-123" })).toBe(true);
    expect(issueKeyIncludesScope({ scope: "eng", displayKey: "ENG-123" })).toBe(true);
    expect(issueKeyIncludesScope({ scope: "Eng", displayKey: "ENG-123" })).toBe(true);
    expect(issueKeyIncludesScope({ scope: "ENG", displayKey: "eng-123" })).toBe(true);
    expect(issueKeyIncludesScope({ scope: " eng ", displayKey: " ENG-123 " })).toBe(true);

    expect(issueKeyIncludesScope({ scope: "en", displayKey: "ENG-123" })).toBe(false);
    expect(issueKeyIncludesScope({ scope: "eng", displayKey: "OPS-123" })).toBe(false);
    expect(issueKeyIncludesScope({ scope: "owner/repo", displayKey: "#42" })).toBe(false);
    expect(issueKeyIncludesScope({ scope: "", displayKey: "-123" })).toBe(false);
    expect(issueKeyIncludesScope({ scope: "   ", displayKey: "-123" })).toBe(false);
  });
});

describe("issueDisplayKey", () => {
  it("omits a repeated scope when its casing differs from the tracker key", () => {
    expect(issueDisplayKey({ scope: "eng", displayKey: "ENG-123" })).toBe("ENG-123");
    expect(issueDisplayKey({ scope: "proj", displayKey: "PROJ-42" })).toBe("PROJ-42");
    expect(issueDisplayKey({ scope: "owner/repo", displayKey: "#42" })).toBe("owner/repo #42");
    expect(issueDisplayKey({ scope: "eng", displayKey: "OPS-123" })).toBe("eng OPS-123");
  });
});

describe("issueChoiceLabels", () => {
  it("treats scopes case-insensitively and avoids repeating team prefixes", () => {
    expect(
      issueChoiceLabels([
        linkedIssue({ scope: "eng", displayKey: "ENG-123", title: "Fix login" }),
        linkedIssue({ scope: "owner/repo", displayKey: "#42", title: "Add test" }),
      ]),
    ).toEqual(["ENG-123 · Fix login", "owner/repo #42 · Add test"]);

    expect(
      issueChoiceLabels([
        linkedIssue({ scope: "Owner/Repo", displayKey: "#1", title: "First" }),
        linkedIssue({ scope: "owner/repo", displayKey: "#2", title: "Second" }),
      ]),
    ).toEqual(["#1 · First", "#2 · Second"]);

    expect(
      issueChoiceLabels([
        linkedIssue({ scope: "eng", displayKey: "ENG-1", title: "First" }),
        linkedIssue({ scope: "ENG", displayKey: "ENG-2", title: "Second" }),
      ]),
    ).toEqual(["ENG-1 · First", "ENG-2 · Second"]);
  });
});

describe("issueWriteAccess", () => {
  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });
});
