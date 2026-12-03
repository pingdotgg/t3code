import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlCommand } from "effect/ui/html";

import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../services/SourceControlApi.test-fixtures.ts";
import { entryRef, selectedOf } from "./issue/issueList.ts";
import { issueRefKey } from "./issue/issueRef.ts";
import { IssuesEvents, IssuesMessage, IssuesView } from "./IssuesView.ts";

it("find focuses the search once per ask and answers it", () => {
  const s = Story.start(IssuesView, { theme: "dark", findRequest: 7 });
  s.keepPending("list");
  assert.deepStrictEqual(s.subscriptions, ["find::7"]);
  s.subscription("find::7", IssuesMessage.ReceivedFindRequest({ seq: 7 }))
    .emitted(IssuesEvents.HandledFindRequest({ seq: 7 }))
    .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(HtmlCommand.Select, { found: true })
    .props((props) => ({ ...props, findRequest: null }));
  assert.deepStrictEqual(s.subscriptions, []);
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
