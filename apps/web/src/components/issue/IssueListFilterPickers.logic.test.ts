import { describe, expect, it } from "vite-plus/test";

import { issueFilterLabelChoices, type IssueLabelChoice } from "./IssueListFilterPickers.logic";

const KNOWN_LABELS: ReadonlyArray<IssueLabelChoice> = [
  { name: "bug", description: "Something is broken", color: "d73a4a" },
  { name: "docs", description: "Documentation updates", color: "0075ca" },
];

describe("issueFilterLabelChoices", () => {
  it("counts only matching labels toward the visible limit, including missing selections", () => {
    const labels = Array.from({ length: 70 }, (_, i) => ({
      name: "label" + i,
      description: i % 2 ? "team" : "",
      color: null,
    }));
    const visible = issueFilterLabelChoices(labels, ["team-local"], "team");
    expect(visible).toHaveLength(30);
    expect(visible[0]?.name).toBe("team-local");
    expect(visible.at(-1)?.name).toBe("label57");
  });
  it("hides a selected label the search does not match, and keeps a matching one's color", () => {
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "docs")).toEqual([KNOWN_LABELS[1]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "zzzz")).toEqual([]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "broken")).toEqual([KNOWN_LABELS[0]]);
  });
});
