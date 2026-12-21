import { describe, expect, it } from "@effect/vitest";

import {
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
