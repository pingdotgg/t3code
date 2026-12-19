import { describe, expect, it } from "@effect/vitest";

import {
  issueAssigneeIds,
  issueAssigneesAfterPicks,
  issueAssigneeSearchView,
  issueAssigneeSelected,
  issueLabelsAfterPicks,
  issuePicksFor,
  issueWriteAfterPicks,
  matchingIssueLabels,
  noIssuePicks,
  toggleIssueAssignee,
  type IssuePicks,
} from "./issueSelection.ts";
import { emptySelection, toggleSelection } from "./pullRequestSelection.ts";

const label = (name: string) => ({ name, color: null, description: null });
const person = (login: string, id: string) => ({ login, id, name: null, avatarUrl: null });

describe("issue picker picks", () => {
  it("writes the whole label set once, and nothing when the picks cancel out", () => {
    const detail = { labels: [label("bug"), label("ui")] };
    let draft = emptySelection<ReturnType<typeof label>>();
    draft = toggleSelection(draft, "docs", label("docs"), false);
    draft = toggleSelection(draft, "bug", label("bug"), true);
    expect(issueLabelsAfterPicks(detail, draft)).toEqual(["ui", "docs"]);
    draft = toggleSelection(draft, "docs", label("docs"), false);
    draft = toggleSelection(draft, "bug", label("bug"), true);
    expect(issueLabelsAfterPicks(detail, draft)).toBeNull();
  });

  it("keeps assignees by login and adds new ones by the tracker's id", () => {
    const detail = {
      assignees: ["Julius", "theo"].map((login) => ({ login, name: null, avatarUrl: null })),
    };
    const removed = toggleIssueAssignee(detail, emptySelection(), person("julius", "u1"));
    const draft = toggleIssueAssignee(detail, removed, person("mark", "u3"));
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["theo", "u3"]);
  });

  it("distinguishes assignable accounts with the same display name", () => {
    const alexA = person("Alex Smith", "alex.a");
    const alexB = person("Alex Smith", "alex.b");
    const detail = { assignees: [alexA], capabilities: { singleAssignee: true } };
    const empty = emptySelection<ReturnType<typeof person>>();
    expect(issueAssigneeSelected(detail, empty, alexA)).toBe(true);
    expect(issueAssigneeSelected(detail, empty, alexB)).toBe(false);
    const draft = toggleIssueAssignee(detail, empty, alexB);
    expect(issueAssigneeSelected(detail, draft, alexA)).toBe(false);
    expect(issueAssigneeSelected(detail, draft, alexB)).toBe(true);
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["alex.b"]);
    const revert = toggleIssueAssignee(detail, draft, alexA);
    expect(issueAssigneesAfterPicks(detail, revert)).toBeNull();
    expect(issueWriteAfterPicks(null, issueAssigneeIds(detail), ["alex.b"])).toEqual(["alex.a"]);
    const cleared = toggleIssueAssignee(detail, draft, alexB);
    expect(issueAssigneesAfterPicks(detail, cleared)).toEqual([]);
    const third = person("Casey", "casey");
    const refreshed = { ...detail, assignees: [third] };
    expect(issueAssigneesAfterPicks(refreshed, cleared)).toBeNull();
    expect(issueAssigneesAfterPicks(refreshed, revert)).toBeNull();
    expect(issueAssigneeSelected(refreshed, cleared, third)).toBe(true);
  });

  it("builds a second write on the first while the detail has not caught up", () => {
    type Label = ReturnType<typeof label>;
    const stale = { labels: [label("bug")] };
    const names = (detail: typeof stale) => detail.labels.map((entry) => entry.name);
    const pick = (picks: IssuePicks<Label>, detail: typeof stale, name: string) => {
      const current = issuePicksFor(picks, detail, true);
      const held = names(detail).includes(name);
      return { ...current, draft: toggleSelection(current.draft, name, label(name), held) };
    };
    const close = (picks: IssuePicks<Label>, detail: typeof stale) => {
      const current = issuePicksFor(picks, detail, true);
      const write = issueWriteAfterPicks(
        issueLabelsAfterPicks(detail, current.draft),
        names(detail),
        current.written,
      );
      return { write, picks: write === null ? current : { ...current, written: write } };
    };

    const first = close(pick(noIssuePicks<Label>(), stale, "docs"), stale);
    expect(first.write).toEqual(["bug", "docs"]);
    // Reopened before the refreshed detail arrives: the second pick keeps the first.
    const second = close(pick(first.picks, stale, "ui"), stale);
    expect(second.write).toEqual(["bug", "docs", "ui"]);
    expect(close(second.picks, stale).write).toBeNull();
    // Taking both back writes the set the stale detail still shows.
    const undone = close(pick(pick(second.picks, stale, "docs"), stale, "ui"), stale);
    expect(undone.write).toEqual(["bug"]);

    const fresh = { labels: [label("bug"), label("docs"), label("ui")] };
    expect(issuePicksFor(second.picks, fresh, false).draft.size).toBe(0);
    // A picker still open over the refresh keeps its picks, which the fresh detail now confirms.
    expect(close(pick(second.picks, fresh, "p1"), fresh).write).toEqual([
      "bug",
      "docs",
      "ui",
      "p1",
    ]);
  });

  it("finds loaded assignees by names typed without their accents", () => {
    const view = issueAssigneeSearchView({
      loaded: [{ ...person("jmo", "u1"), name: "José Müller" }, person("theo", "u2")],
      searchable: false,
      query: "jose mul",
      debouncedQuery: "jose mul",
      search: { data: null, isPending: false, error: null },
    });
    expect(view.candidates.map((candidate) => candidate.id)).toEqual(["u1"]);
  });

  it("finds labels by names and descriptions typed without their accents", () => {
    const labels = [
      label("Priorité"),
      { ...label("ux"), description: "Expérience utilisateur" },
      label("bug"),
    ];
    const names = (query: string) => matchingIssueLabels(labels, query).map((entry) => entry.name);
    expect(names("priorite")).toEqual(["Priorité"]);
    expect(names("experience")).toEqual(["ux"]);
    expect(names("ux exp")).toEqual(["ux"]);
    expect(names("  ")).toEqual(["Priorité", "ux", "bug"]);
  });

  it("keeps Greek labels visible when a search prefix ends in sigma", () => {
    const names = (query: string) =>
      matchingIssueLabels([label("Κόσμος"), label("ux")], query).map((entry) => entry.name);
    expect(names("ΚΌΣ")).toEqual(["Κόσμος"]);
    expect(names("κόσμοσ")).toEqual(["Κόσμος"]);
  });
});
