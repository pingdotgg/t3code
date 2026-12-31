import { describe, expect, it } from "@effect/vitest";
import { IssueTrackerKind } from "@t3tools/contracts/issue";

import {
  issueAssigneeSearchView,
  issueAssigneeSelection,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
  issuePicksFor,
  issueWriteAfterPicks,
  matchingIssueAssignees,
  matchingIssueLabels,
  noIssuePicks,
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
      tracker: IssueTrackerKind.make("github"),
      assignees: [person("Julius", "u1"), person("theo", "u2")],
    };
    const initial = issueAssigneeSelection(detail, emptySelection());
    const removed = initial.toggle(person("julius", "u1"));
    const draft = issueAssigneeSelection(detail, removed).toggle(person("mark", "u3"));
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["theo", "u3"]);
  });

  it("replaces or clears a Linear assignee missing from the team list", () => {
    const detail = { tracker: IssueTrackerKind.make("linear"), assignees: [person("sam", "u1")] };
    const alice = person("alice", "u2");
    const bob = person("bob", "u3");
    const [sam] = matchingIssueAssignees(detail, [alice, bob], [], "sam");
    if (!sam) throw new Error("The current assignee must be removable");
    expect(matchingIssueAssignees(detail, null, [], "")).toEqual([]);
    const initial = issueAssigneeSelection(detail, emptySelection());
    expect(initial.selected(sam)).toBe(true);
    const cleared = initial.toggle(sam);
    expect(issueAssigneeSelection(detail, cleared).selected(sam)).toBe(false);
    expect(issueAssigneesAfterPicks(detail, cleared)).toEqual([]);
    const refreshed = { ...detail, assignees: [bob] };
    expect(issueAssigneesAfterPicks(refreshed, cleared)).toBeNull();
    expect(issueAssigneeSelection(refreshed, cleared).selected(bob)).toBe(true);

    const draft = initial.toggle(alice);
    const picked = issueAssigneeSelection(detail, draft);
    expect(picked.selected(sam)).toBe(false);
    expect(picked.selected(alice)).toBe(true);
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["u2"]);
    expect(issueAssigneesAfterPicks(detail, picked.toggle(bob))).toEqual(["u3"]);
    expect(issueAssigneesAfterPicks(detail, picked.toggle(sam))).toBeNull();
    expect(issueAssigneesAfterPicks(detail, picked.toggle(alice))).toEqual([]);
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

  it("tells a label added on the tracker since the read apart from one the picker removed", () => {
    const write = (held: ReadonlyArray<string>, picked: ReadonlyArray<string>) => {
      let draft = emptySelection<ReturnType<typeof label>>();
      for (const name of picked)
        draft = toggleSelection(draft, name, label(name), held.includes(name));
      return issueWriteAfterPicks(
        issueLabelsAfterPicks({ labels: held.map(label) }, draft),
        held,
        null,
      );
    };
    // The tracker holds "bug" and "needs-triage" in both; only the second picker saw and unchecked it.
    const unseen = write(["bug"], ["area:web"]);
    const removed = write(["bug", "needs-triage"], ["area:web", "needs-triage"]);
    expect(unseen).not.toEqual(removed);
  });

  it("finds loaded assignees by names typed without their accents", () => {
    const view = issueAssigneeSearchView({
      detail: null,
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
