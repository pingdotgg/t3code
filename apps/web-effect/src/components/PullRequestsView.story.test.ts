import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PersistStoredValue } from "../lib/storage.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../services/SourceControlApi.test-fixtures.ts";
import { selectedOf } from "./pullRequest/pullRequestList.ts";
import { entryRef } from "./pullRequest/pullRequestListQueries.ts";
import { PullRequestsEvents, PullRequestsMessage, PullRequestsView } from "./PullRequestsView.ts";

it("find focuses the search once per ask and answers it", () => {
  const s = Story.start(PullRequestsView, { theme: "dark", findRequest: 3 });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("list").keepPending("restored");
  assert.deepStrictEqual(s.subscriptions, ["find::3"]);
  s.subscription("find::3", PullRequestsMessage.ReceivedFindRequest({ seq: 3 }))
    .emitted(PullRequestsEvents.HandledFindRequest({ seq: 3 }))
    .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(HtmlCommand.Select, { found: true })
    // The shell drops the ask once handled, so nothing is left to repeat.
    .props((props) => ({ ...props, findRequest: null }));
  assert.deepStrictEqual(s.subscriptions, []);
  s.props((props) => ({ ...props, findRequest: 4 }));
  assert.deepStrictEqual(s.subscriptions, ["find::4"]);
});

it.effect("each arrow-key move asks the list to scroll to the new pick", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const answer = yield* api.listPullRequests({ state: "open" });
    const s = Story.start(PullRequestsView, { theme: "dark" });
    s.resolve(HtmlCommand.Focus, { found: true })
      .loaded("restored", { page: null, partitions: null })
      .loaded("list", [
        {
          query: "",
          entries: answer.entries,
          viewers: answer.viewers,
          providers: answer.providers,
          errors: [],
          nextCursors: {},
          truncated: false,
        },
      ])
      .loaded("partitions", { authored: [], reviewing: [] });
    const picked = () => ({
      number: selectedOf(s.model.localRoute.search)?.number,
      scroll: s.model.scrollRequest,
    });
    assert.deepStrictEqual(picked(), { number: undefined, scroll: 0 });
    s.send(PullRequestsMessage.PressedListKey({ key: "ArrowDown" }));
    assert.deepStrictEqual(picked(), { number: 142, scroll: 1 });
    s.send(PullRequestsMessage.PressedListKey({ key: "ArrowDown" }));
    assert.deepStrictEqual(picked(), { number: 138, scroll: 2 });
    // A row picked before is a new request, so the list scrolls back to it.
    s.send(PullRequestsMessage.PressedListKey({ key: "ArrowUp" }));
    assert.deepStrictEqual(picked(), { number: 142, scroll: 3 });
    // A click picks a row the pointer is already on, so the list stays put.
    const clicked = answer.entries.find((entry) => entry.number === 138);
    assert.isDefined(clicked);
    s.send(PullRequestsMessage.SelectedPullRequest({ reference: entryRef(clicked) }));
    assert.deepStrictEqual(picked(), { number: 138, scroll: 3 });
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

it("a changed filter is saved for the next visit in apps/web's shape", () => {
  const s = Story.start(PullRequestsView, { theme: "dark" });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("restored").keepPending("list");
  s.send(PullRequestsMessage.PickedSort({ sort: "newest" }));
  const saved = s.pending.find((entry) => entry.command.name === "PersistStoredValue");
  assert.deepStrictEqual(saved?.command.args, {
    key: "t3.pullRequests.preferences",
    value: JSON.stringify({ involvement: "all", state: "open", sort: "newest" }),
  });
  s.resolve(PersistStoredValue, Component.noop);
});
