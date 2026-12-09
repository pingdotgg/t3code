import { describe, expect, it } from "@effect/vitest";

import {
  issueAssigneeSearchView,
  issueAssigneesAfterPicks,
  issueLabelsAfterPicks,
  issueLabelSearchView,
  issuePicksFor,
  issueWriteAfterPicks,
  matchingIssueLabels,
  noIssuePicks,
  retainedIssueLabels,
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
    const detail = { assignees: [person("Julius", "u1"), person("theo", "u2")] };
    let draft = emptySelection<ReturnType<typeof person>>();
    draft = toggleSelection(draft, "u1", person("julius", "u1"), true);
    draft = toggleSelection(draft, "u3", person("mark", "u3"), false);
    expect(issueAssigneesAfterPicks(detail, draft)).toEqual(["theo", "u3"]);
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
});

describe("Jira label search", () => {
  const local = { ...label("cs-local"), description: "Loaded label" };
  const billing = label("cs-billing");
  const support = label("cs-support");
  const data = { labels: [local], labelSearch: true, truncated: true };
  const query = "cs-";

  it("keeps a remote pick in place and retains it when the query is cleared", () => {
    const detail = { labels: [label("applied-outside-the-catalogue")] };
    const search = {
      data: { labels: [label(local.name), billing, support], truncated: false },
      isPending: false,
      error: null,
    };
    const draft = toggleSelection(emptySelection<typeof support>(), support.name, support, false);
    const retained = retainedIssueLabels(detail, draft);
    const searching = issueLabelSearchView({
      data,
      retained,
      query,
      debouncedQuery: query,
      search,
    });
    expect(searching.candidates).toEqual([local, billing, support]);

    const cleared = issueLabelSearchView({
      data,
      retained,
      query: "",
      debouncedQuery: query,
      search,
    });
    expect(cleared.candidates).toEqual([label("applied-outside-the-catalogue"), support, local]);
  });

  it("reports the current remote error alongside local matches and discards an old error", () => {
    const search = { data: null, isPending: false, error: "Jira could not be reached." };
    const current = issueLabelSearchView({
      data,
      retained: [],
      query,
      debouncedQuery: query,
      search,
    });
    expect(current.candidates).toEqual([local]);
    expect(current.error).toBe(search.error);

    const stale = issueLabelSearchView({
      data,
      retained: [],
      query,
      debouncedQuery: "cs-b",
      search,
    });
    expect(stale.candidates).toEqual([local]);
    expect(stale.error).toBeNull();
  });
});
