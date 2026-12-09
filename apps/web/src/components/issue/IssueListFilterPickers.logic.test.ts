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
];

const MANY_LABELS: ReadonlyArray<IssueLabelChoice> = Array.from({ length: 40 }, (_, index) => ({
  name: `label-${index}`,
  color: null,
}));

const MANY_PEOPLE: ReadonlyArray<IssueAssigneeChoice> = Array.from({ length: 40 }, (_, index) => ({
  login: `user-${index}`,
  name: null,
}));

describe("issueFilterLabelChoices", () => {
  it("hides a selected label the search does not match, and keeps a matching one's color", () => {
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "docs")).toEqual([KNOWN_LABELS[1]]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "zzzz")).toEqual([]);
    expect(issueFilterLabelChoices(KNOWN_LABELS, ["bug"], "broken")).toEqual([KNOWN_LABELS[0]]);
  });

  it("keeps a selected label listed past the visible cut", () => {
    const visible = issueFilterLabelChoices(MANY_LABELS, ["label-35"], "");
    expect(visible.map((label) => label.name)).toEqual([
      ...MANY_LABELS.slice(0, 30).map((label) => label.name),
      "label-35",
    ]);
  });
});

describe("issueFilterAssigneeChoices", () => {
  it("leads with the tracker's search results and keeps the selected person past the cut", () => {
    const searched = [{ login: "remote", name: "Remote Person" }];
    const visible = issueFilterAssigneeChoices(MANY_PEOPLE, "user-35", "user", searched);
    expect(visible.map((actor) => actor.login)).toEqual([
      "remote",
      ...MANY_PEOPLE.slice(0, 29).map((actor) => actor.login),
      "user-35",
    ]);
  });
});
