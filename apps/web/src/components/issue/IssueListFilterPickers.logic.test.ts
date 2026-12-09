import { describe, expect, it } from "vite-plus/test";

import {
  endedIteration,
  issueFilterLabelChoices,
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
});

describe("endedIteration", () => {
  const team = {
    name: "Web Team",
    currentIteration: { name: "Sprint 6", finishDate: "2026-10-30T00:00:00Z" },
  };

  it("names a current iteration whose finish day has passed", () => {
    expect(endedIteration(team, new Date(2026, 10, 26))).toEqual({
      name: "Sprint 6",
      endedOn: "30 Oct",
    });
  });

  it("treats the finish day itself as still running", () => {
    expect(endedIteration(team, new Date(2026, 9, 30, 18))).toBeNull();
    expect(endedIteration(team, new Date(2026, 9, 1))).toBeNull();
  });

  it("says nothing without a finish date or an iteration", () => {
    expect(endedIteration({ name: "Web Team" }, new Date(2026, 10, 26))).toBeNull();
    expect(
      endedIteration({ ...team, currentIteration: { name: "Sprint 6" } }, new Date(2026, 10, 26)),
    ).toBeNull();
    expect(
      endedIteration(
        { ...team, currentIteration: { name: "S", finishDate: "garbage" } },
        new Date(2026, 10, 26),
      ),
    ).toBeNull();
  });
});
