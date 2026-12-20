import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlCommand } from "effect/ui/html";
import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";

import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../services/SourceControlApi.test-fixtures.ts";
import { entryRef, issueFilterChoices, selectedOf } from "./issue/issueList.ts";
import { issueRefKey } from "./issue/issueRef.ts";
import { IssuesEvents, IssuesMessage, IssuesView } from "./IssuesView.ts";

it("find focuses the search once per ask and answers it", () => {
  const s = Story.start(IssuesView, { theme: "dark", findRequest: 7 });
  const finds = () => s.subscriptions.filter((key) => key.startsWith("find:"));
  s.keepPending("list");
  assert.deepStrictEqual(finds(), ["find::7"]);
  s.subscription("find::7", IssuesMessage.ReceivedFindRequest({ seq: 7 }))
    .emitted(IssuesEvents.HandledFindRequest({ seq: 7 }))
    .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(HtmlCommand.Select, { found: true })
    .props((props) => ({ ...props, findRequest: null }));
  assert.deepStrictEqual(finds(), []);
});

it.effect("each arrow-key move asks the list to scroll to the new pick", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const answer = yield* api.listIssues({ state: "open" });
    const s = Story.start(IssuesView, { theme: "dark" });
    s.loaded("list", [
      {
        query: "",
        entries: answer.entries,
        trackers: answer.trackers,
        errors: [],
        nextCursors: {},
        scopes: [],
      },
    ]);
    const picked = () => ({
      key: selectedOf(s.model.localRoute.search)?.key,
      scroll: s.model.scrollRequest,
    });
    assert.deepStrictEqual(picked(), { key: undefined, scroll: 0 });
    // Each press is a new scroll request, even when the pick stays on the only row.
    s.send(IssuesMessage.PressedListKey({ key: "ArrowDown" }));
    assert.deepStrictEqual(picked(), { key: "98", scroll: 1 });
    s.send(IssuesMessage.PressedListKey({ key: "j" }));
    assert.deepStrictEqual(picked(), { key: "98", scroll: 2 });
    // Keys that don't move the pick ask for nothing.
    s.send(IssuesMessage.PressedListKey({ key: "x" }));
    assert.deepStrictEqual(picked(), { key: "98", scroll: 2 });
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

it.effect("each issue opened gets a panel tab, and closing the shown one shows its neighbour", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const answer = yield* api.listIssues({ state: "open" });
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
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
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

it("label and people filters list every loaded choice, not just the first few, as apps/web", () => {
  const labels = Array.from({ length: 120 }, (_, index) => ({ name: `label-${index}` }));
  const choices = issueFilterChoices(
    labels,
    [],
    "",
    (label) => label.name,
    (label) => [label.name],
    (name) => ({ name }),
  );
  assert.strictEqual(choices.length, 120);
});
