import { describe, expect, it } from "vite-plus/test";

import {
  issueFilterAssigneeChoices,
  issueFilterLabelChoices,
  type IssueAssigneeChoice,
  type IssueLabelChoice,
} from "./IssueListFilterPickers.logic";

const KNOWN_LABELS: ReadonlyArray<IssueLabelChoice> = [
  { name: "bug", description: "Something is broken", color: "d73a4a" },
  { name: "docs", description: "Documentation updates", color: "0075ca" },
  { name: "Κόσμος", description: null, color: null },
  { name: "Priorité", description: null, color: null },
];

const KNOWN_ASSIGNEES: ReadonlyArray<IssueAssigneeChoice> = [
  { login: "Alice", name: "Alice Smith" },
  { login: "bob", name: null },
];

describe("issueFilterLabelChoices", () => {
  it("hides a selected label the search does not match, and keeps a matching one's color", () => {
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "docs")).toEqual([KNOWN_LABELS[1]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "zzzz")).toEqual([]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "broken")).toEqual([KNOWN_LABELS[0]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, [], "ΚΌΣ")).toEqual([KNOWN_LABELS[2]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, [], "priorite")).toEqual([KNOWN_LABELS[3]]);
  });

  it("reconciles selected labels and duplicate candidates regardless of casing", () => {
    expect(
      issueFilterLabelChoices(
        [
          { name: "Bug", description: null, color: null },
          { name: "bug", description: "Broken", color: "d73a4a" },
        ],
        ["bug", "Missing", "missing"],
        "",
      ),
    ).toEqual([
      { name: "Missing", description: null, color: null },
      { name: "Bug", description: "Broken", color: "d73a4a" },
    ]);
  });

  it("lists every loaded label, not just the first few", () => {
    const labels = Array.from({ length: 120 }, (_, index) => ({
      name: `label-${index}`,
      description: null,
      color: null,
    }));
    expect(issueFilterLabelChoices(labels, [], "")).toHaveLength(120);
  });
});

describe("issueFilterAssigneeChoices", () => {
  it("reconciles selected and searched assignees regardless of casing", () => {
    expect(issueFilterAssigneeChoices(KNOWN_ASSIGNEES, "alice", "")).toEqual(KNOWN_ASSIGNEES);
    expect(
      issueFilterAssigneeChoices([{ login: "Alice", name: null }], "alice", "alice@example.com", [
        { login: "alice", name: "Alice Smith" },
      ]),
    ).toEqual([{ login: "Alice", name: "Alice Smith" }]);
  });
});
