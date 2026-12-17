import { describe, expect, it } from "@effect/vitest";

import {
  changeBatches,
  emptySelection,
  isSelected,
  matchingPullRequestLabels,
  selectionChanges,
  toggleSelection,
  type SelectionDraft,
} from "./pullRequestSelection.ts";

const host = new Set(["bug"]);
const hostSelected = (key: string) => host.has(key);

function pick(draft: SelectionDraft<string>, key: string) {
  return toggleSelection(draft, key, key, hostSelected(key));
}

describe("pull request selection draft", () => {
  it("collapses several picks into one add and one remove", () => {
    let draft = emptySelection<string>();
    for (const key of ["docs", "bug", "feature", "chore", "chore"]) draft = pick(draft, key);
    expect(isSelected(draft, "bug", true)).toBe(false);
    expect(isSelected(draft, "docs", false)).toBe(true);
    expect(selectionChanges(draft, hostSelected)).toEqual({
      add: ["docs", "feature"],
      remove: ["bug"],
    });
  });

  it("sends nothing for a pick toggled back", () => {
    const draft = pick(pick(emptySelection(), "bug"), "bug");
    expect(draft.size).toBe(0);
    expect(selectionChanges(draft, hostSelected)).toEqual({ add: [], remove: [] });
  });

  it("diffs against the host's state at close, not at the pick", () => {
    const draft = pick(pick(emptySelection(), "docs"), "bug");
    const refreshed = new Set(["docs"]);
    expect(selectionChanges(draft, (key) => refreshed.has(key))).toEqual({ add: [], remove: [] });
  });

  it("splits a change into writes the contract accepts", () => {
    const labels = Array.from({ length: 26 }, (_, index) => `label-${index}`);
    expect(changeBatches(labels).map((batch) => batch.length)).toEqual([25, 1]);
    expect(changeBatches([])).toEqual([]);
  });

  it("matches Greek final sigma inside labels and descriptions like the PR filters", () => {
    const labels = [
      { name: "ΚΟΣΜΟΣ", description: null },
      { name: "help", description: "κόσμος" },
      { name: "other", description: null },
    ];
    expect(matchingPullRequestLabels(labels, "ΚΟΣ")).toEqual([labels[0]]);
    expect(matchingPullRequestLabels(labels, "κός")).toEqual([labels[1]]);
  });

  it("finds labels by names and descriptions typed without their accents", () => {
    const label = (name: string, description: string | null = null) => ({
      name,
      color: null,
      description,
      isApplied: false,
    });
    const labels = [label("Priorité"), label("ux", "Expérience utilisateur"), label("bug")];
    const names = (query: string) =>
      matchingPullRequestLabels(labels, query).map((entry) => entry.name);
    expect(names("priorite")).toEqual(["Priorité"]);
    expect(names("experience")).toEqual(["ux"]);
    expect(names("ux exp")).toEqual(["ux"]);
    expect(names("  ")).toEqual(["Priorité", "ux", "bug"]);
  });
});
