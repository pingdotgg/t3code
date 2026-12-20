import { describe, expect, it } from "vite-plus/test";

import {
  issueFilterAssigneeChoices,
  issueFilterLabelChoices,
  matchesIssueFilterQuery,
  type IssueLabelChoice,
} from "./IssueListFilterPickers.logic";

const KNOWN_LABELS: ReadonlyArray<IssueLabelChoice> = [
  { name: "bug", description: "Something is broken", color: "d73a4a" },
  { name: "docs", description: "Documentation updates", color: "0075ca" },
];

describe("issueFilterLabelChoices", () => {
  it("hides a selected label the search does not match, and keeps a matching one's color", () => {
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "docs")).toEqual([KNOWN_LABELS[1]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "zzzz")).toEqual([]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "broken")).toEqual([KNOWN_LABELS[0]]);
  });

  it("lists every loaded label, not just the first few", () => {
    const labels = Array.from({ length: 120 }, (_, index) => ({
      name: `label-${index}`,
      description: null,
      color: null,
    }));
    expect(issueFilterLabelChoices(labels, [], "")).toHaveLength(120);
  });

  it("matches Greek sigma forms and Latin accents across issue filter pickers", () => {
    expect(matchesIssueFilterQuery("ΟΣ", "ΟΣΑ")).toBe(true);
    expect(matchesIssueFilterQuery("priorite", "Priorité")).toBe(true);
    const labels: ReadonlyArray<IssueLabelChoice> = [
      { name: "Κόσμος", description: null, color: null },
      { name: "Priorité", description: null, color: null },
    ];
    expect(issueFilterLabelChoices(labels, [], "ΚΌΣ")).toEqual([labels[0]]);
    expect(issueFilterLabelChoices(labels, [], "priorite")).toEqual([labels[1]]);
    const assignees = [{ login: "konstantinos", name: "Κωνσταντίνος" }];
    expect(issueFilterAssigneeChoices(assignees, undefined, "ΚΩΝΣ")).toEqual(assignees);
  });
});
