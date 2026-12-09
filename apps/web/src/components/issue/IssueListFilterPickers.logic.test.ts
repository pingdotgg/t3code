import { describe, expect, it } from "vite-plus/test";

import {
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
});

describe("matchesIssueFilterQuery", () => {
  it("matches accented names, precomposed or decomposed, typed without accents", () => {
    expect(matchesIssueFilterQuery("jose", "José")).toBe(true);
    expect(matchesIssueFilterQuery("jose", "Jose\u0301")).toBe(true);
    expect(matchesIssueFilterQuery("jose", "Jesús")).toBe(false);
  });
});
