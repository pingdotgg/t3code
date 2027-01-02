import { describe, expect, it } from "@effect/vitest";
import {
  type IssueAssigneeCandidate,
  type IssueLabelCandidate,
  IssueTrackerKind,
  IssueUpdateInput,
} from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

import {
  issueAssigneeSearchView,
  issueAssigneeSelection,
  issueAssigneeUpdate,
  issueAssigneesAfterPicks,
  issueLabelUpdate,
  issueLabelsAfterPicks,
  issuePicksAfterFailedWrite,
  issuePicksFor,
  issueWriteAfterPicks,
  matchingIssueAssignees,
  matchingIssueLabels,
  noIssuePicks,
  type IssuePicks,
} from "./issueSelection.ts";
import { emptySelection, toggleSelection } from "./pullRequestSelection.ts";

const decodeIssueUpdate = Schema.decodeSync(IssueUpdateInput);
const label = (name: string): IssueLabelCandidate => ({ name, color: null, description: null });
const person = (login: string, id: string): IssueAssigneeCandidate => ({
  login,
  id,
  name: null,
  avatarUrl: null,
});

describe("issue picker picks", () => {
  it("writes the whole label set once, and nothing when the picks cancel out", () => {
    const detail = { labels: [label("bug"), label("ui")] };
    let draft = emptySelection<ReturnType<typeof label>>();
    draft = toggleSelection(draft, "docs", label("docs"), false);
    draft = toggleSelection(draft, "bug", label("bug"), true);
    expect(issueLabelsAfterPicks(detail, draft)?.values).toEqual(["ui", "docs"]);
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
    expect(issueAssigneesAfterPicks(detail, draft)?.values).toEqual(["theo", "u3"]);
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
    expect(issueAssigneesAfterPicks(detail, cleared)?.values).toEqual([]);
    const refreshed = { ...detail, assignees: [bob] };
    expect(issueAssigneesAfterPicks(refreshed, cleared)).toBeNull();
    expect(issueAssigneeSelection(refreshed, cleared).selected(bob)).toBe(true);

    const draft = initial.toggle(alice);
    const picked = issueAssigneeSelection(detail, draft);
    expect(picked.selected(sam)).toBe(false);
    expect(picked.selected(alice)).toBe(true);
    expect(issueAssigneesAfterPicks(detail, draft)?.values).toEqual(["u2"]);
    expect(issueAssigneesAfterPicks(detail, picked.toggle(bob))?.values).toEqual(["u3"]);
    expect(issueAssigneesAfterPicks(detail, picked.toggle(sam))).toBeNull();
    expect(issueAssigneesAfterPicks(detail, picked.toggle(alice))?.values).toEqual([]);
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
    expect(first.write?.values).toEqual(["bug", "docs"]);
    // Reopened before the refreshed detail arrives: the second pick keeps the first.
    const second = close(pick(first.picks, stale, "ui"), stale);
    expect(second.write).toMatchObject({
      values: ["bug", "docs", "ui"],
      // Both picks, so the write holds even if it overtakes the first.
      add: [label("docs"), label("ui")],
    });
    expect(close(second.picks, stale).write).toBeNull();
    // Taking both back writes the set the stale detail still shows.
    const undone = close(pick(pick(second.picks, stale, "docs"), stale, "ui"), stale);
    expect(undone.write).toMatchObject({
      values: ["bug"],
      add: [],
      remove: [label("docs"), label("ui")],
    });

    const fresh = { labels: [label("bug"), label("docs"), label("ui")] };
    expect(issuePicksFor(second.picks, fresh, false).draft.size).toBe(0);
    // A picker still open over the refresh keeps its picks, which the fresh detail now confirms.
    expect(close(pick(second.picks, fresh, "p1"), fresh).write).toMatchObject({
      values: ["bug", "docs", "ui", "p1"],
      add: [label("p1")],
      remove: [],
    });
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

  it("sends an assignee pick as the id it was picked with and its undo as the login", () => {
    type Person = ReturnType<typeof person>;
    const detail = { tracker: IssueTrackerKind.make("gitlab"), assignees: [person("sam", "sam")] };
    const alex = person("alex", "1234");
    const close = (draft: ReturnType<typeof emptySelection<Person>>, written: IssuePicks<Person>) =>
      issueWriteAfterPicks(issueAssigneesAfterPicks(detail, draft), ["sam"], written.written);
    const selection = issueAssigneeSelection(detail, emptySelection<Person>());
    const picked = selection.toggle(alex);
    const first = close(picked, noIssuePicks());
    if (!first) throw new Error("The pick must be written");
    expect(issueAssigneeUpdate(detail, first)).toEqual({
      assignees: ["sam", "1234"],
      assigneeChanges: { add: [{ id: "1234", login: "alex" }], remove: [] },
    });
    // Taken back before the detail caught up: the issue names them by login, not by that id.
    const second = close(emptySelection(), { ...noIssuePicks(), written: first });
    if (!second) throw new Error("The undo must be written");
    expect(issueAssigneeUpdate(detail, second)).toEqual({
      assignees: ["sam"],
      assigneeChanges: { add: [], remove: ["alex"] },
    });
    // One assignee is a choice, not a set to merge into.
    const linear = { ...detail, tracker: IssueTrackerKind.make("linear") };
    expect(issueAssigneeUpdate(linear, first)).toEqual({ assignees: ["sam", "1234"] });
  });

  it("keeps the undo of a written pick in the writes that follow it", () => {
    const detail = { labels: [label("bug")] };
    const held = ["bug"];
    const picked = (names: ReadonlyArray<string>) =>
      names.reduce(
        (draft, name) => toggleSelection(draft, name, label(name), held.includes(name)),
        emptySelection<IssueLabelCandidate>(),
      );
    const close = (picks: IssuePicks<IssueLabelCandidate>) => {
      const write = issueWriteAfterPicks(
        issueLabelsAfterPicks(detail, picks.draft),
        held,
        picks.written,
      );
      if (!write) throw new Error("The picks must be written");
      return { ...picks, written: write };
    };
    const removed = close({ ...noIssuePicks(), basis: detail, draft: picked(["bug"]) });
    expect(removed.written.remove).toEqual([label("bug")]);
    const restored = close({ ...removed, draft: picked([]) });
    expect(restored.written.add).toEqual([label("bug")]);
    // The restore may still fail, so a write that overtakes it restores the label too.
    const overtaking = close({ ...restored, draft: picked(["ui"]) });
    expect(overtaking.written.add).toEqual([label("ui"), label("bug")]);
    // It failed while the picker was open again: the next close still carries it.
    const reopened = { ...restored, draft: picked(["ui"]) };
    const afterFailure = close(issuePicksAfterFailedWrite(reopened, restored));
    expect(afterFailure.written.add).toEqual([label("ui"), label("bug")]);
    // A failed write is not counted as sent.
    const again = { ...restored, draft: picked([]) };
    expect(issuePicksAfterFailedWrite(again, restored).written?.values).toBeNull();
  });

  it("sends an update the contract accepts when more labels are removed than a write may set", () => {
    const names = Array.from({ length: 51 }, (_, index) => `label-${index}`);
    let draft = emptySelection<IssueLabelCandidate>();
    for (const name of names) draft = toggleSelection(draft, name, label(name), true);
    const detail = { labels: names.map(label) };
    const write = issueWriteAfterPicks(issueLabelsAfterPicks(detail, draft), names, null);
    if (!write) throw new Error("The removal must be written");
    const input = decodeIssueUpdate({
      projectId: "web",
      tracker: "jira",
      scope: "OPS",
      key: "OPS-1",
      ...issueLabelUpdate(write),
    });
    expect(input.labels).toEqual([]);
    expect(input.labelChanges).toEqual({ add: [], remove: names });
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
