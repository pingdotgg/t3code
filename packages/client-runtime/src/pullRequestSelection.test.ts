import { describe, expect, it } from "@effect/vitest";

import {
  emptySelection,
  hostLabelQuery,
  isSelected,
  labelSearchView,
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

  it("adds what the host finds past its first page, never for text it has not answered yet", () => {
    const label = (name: string) => ({ name, description: null });
    const input = {
      loaded: [label("area/web"), label("bug")],
      searchable: true,
      query: "web",
      debouncedQuery: "web",
      searched: [label("area/web"), label("website")],
      search: { isPending: false, error: null },
    };
    const names = (change: Partial<typeof input>) =>
      labelSearchView({ ...input, ...change }).candidates.map((entry) => entry.name);
    expect(names({})).toEqual(["area/web", "website"]);
    expect(names({ query: "webs" })).toEqual([]);
    expect(labelSearchView({ ...input, query: "webs" }).pending).toBe(true);
    expect(names({ query: "", debouncedQuery: "web" })).toEqual(["area/web", "bug"]);

    const failed = { ...input, loaded: [], searched: undefined };
    const search = { isPending: false, error: "offline" };
    expect(labelSearchView({ ...failed, search }).error).toBe("offline");

    expect(hostLabelQuery(true, "web")).toBe("web");
    expect(hostLabelQuery(true, "")).toBeNull();
    expect(hostLabelQuery(undefined, "web")).toBeNull();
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
