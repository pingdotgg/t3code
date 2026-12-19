import { describe, expect, it } from "vite-plus/test";

import { issueFilterLabelChoices, type IssueLabelChoice } from "./IssueListFilterPickers.logic";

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
});
