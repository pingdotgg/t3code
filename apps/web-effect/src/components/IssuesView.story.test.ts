import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";

import { issueListAnswer } from "../../testkit/fixtures/SourceControl.ts";
import { entryRef, issueFilterChoices, selectedOf } from "./issue/issueList.ts";
import { issueRefKey } from "./issue/issueRef.ts";
import { IssuesMessage, IssuesView } from "./IssuesView.ts";
import { shownPanelWidth } from "./panel/panelWidth.ts";

it.effect("each issue opened gets a panel tab, and closing the shown one shows its neighbour", () =>
  Effect.sync(() => {
    const answer = issueListAnswer("open");
    const [first] = answer.entries;
    const ref = (key: string) => ({ ...entryRef(first!), key });
    const s = Story.start(IssuesView, { theme: "dark" });
    s.keepPending("list");
    s.send(IssuesMessage.SelectedIssue({ reference: ref("1") }));
    s.send(IssuesMessage.SelectedIssue({ reference: ref("2") }));
    s.send(IssuesMessage.SelectedIssue({ reference: ref("1") }));
    const keys = () => s.model.tabs.map((tab) => tab.key);
    assert.deepStrictEqual(keys(), ["1", "2"]);
    s.send(IssuesMessage.ClosedIssueTab({ key: issueRefKey(ref("1")) }));
    assert.deepStrictEqual(keys(), ["2"]);
    assert.strictEqual(selectedOf(s.model.localRoute.search)?.key, "2");
  }),
);

it("the assignee search asks the trackers that search people, and lists who they found", () => {
  const scope = {
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    tracker: IssueTrackerKind.make("jira"),
    host: "acme.atlassian.net",
    scope: "ENG",
  };
  const s = Story.start(IssuesView, { theme: "dark" });
  s.loaded("list", [
    { query: "", entries: [], trackers: [], errors: [], nextCursors: {}, scopes: [scope] },
  ]);
  s.send(IssuesMessage.RequestedOpenMenu({ menu: "filters" }));
  s.loaded("candidates", scope, {
    labels: [],
    assignees: [{ login: "theo", name: "Theo", avatarUrl: null, id: "theo" }],
    assigneeSearch: true,
    truncated: true,
  });
  s.send(IssuesMessage.OpenedFilterSubmenu({ id: "assignee" }));
  s.send(IssuesMessage.UpdatedOptionQuery({ group: "assignee", query: " maria@acme.com " }));
  const args = { ...scope, query: "maria@acme.com" };
  assert.deepStrictEqual(
    s.queries.peopleSearch.map((entry) => entry.args),
    [args],
  );
  s.keepPending("peopleSearch");
  // Text past what the trackers take searches only the listed people.
  s.send(IssuesMessage.UpdatedOptionQuery({ group: "assignee", query: "x".repeat(321) }));
  assert.strictEqual(s.queries.peopleSearch.length, 0);
  s.send(IssuesMessage.UpdatedOptionQuery({ group: "assignee", query: "maria@acme.com" }));
  const found = { login: "mgarcia", name: "Maria Garcia" };
  s.loaded("peopleSearch", args, {
    labels: [],
    assignees: [{ ...found, avatarUrl: null, id: "acct-7" }],
    truncated: false,
  });
  // The email matches neither field of the found person; the tracker's search vouches for them.
  const known: ReadonlyArray<{ login: string; name: string | null }> = [
    { login: "theo", name: "Theo" },
  ];
  const choices = issueFilterChoices(
    known,
    [],
    "maria@acme.com",
    (actor) => actor.login,
    (actor) => [actor.login, actor.name],
    (login) => ({ login, name: null }),
    [found],
  );
  assert.deepStrictEqual(choices, [found]);
});

it("label and people filters find a name typed without its accents, as apps/web (#51603)", () => {
  const people: ReadonlyArray<{ login: string; name: string | null }> = [
    { login: "jose", name: "José Martínez" },
    { login: "theo", name: "Theo" },
  ];
  const choices = issueFilterChoices(
    people,
    [],
    "martinez",
    (actor) => actor.login,
    (actor) => [actor.login, actor.name],
    (login) => ({ login, name: null }),
  );
  assert.deepStrictEqual(
    choices.map((actor) => actor.login),
    ["jose"],
  );
});

it("the issue panel's default width shrinks with the window but never grows with it, as apps/web (#67956)", () => {
  const s = Story.start(IssuesView, { theme: "dark" });
  s.keepPending("list");
  s.send(IssuesMessage.MeasuredPanel({ room: { viewportWidth: 1000, rowWidth: 1000 } }));
  assert.strictEqual(shownPanelWidth(s.model.panelWidth), 500);
  s.send(IssuesMessage.MeasuredPanel({ room: { viewportWidth: 1600, rowWidth: 1600 } }));
  assert.strictEqual(shownPanelWidth(s.model.panelWidth), 500);
  // An unsaved default is not saved as the window grows.
  assert.isNull(s.model.panelWidth.stored);
});
