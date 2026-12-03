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
import {
  CloseBatch,
  PullRequestsEvents,
  PullRequestsMessage,
  PullRequestsView,
} from "./PullRequestsView.ts";
import { pullRequestRefKey } from "./pullRequest/pullRequestRef.ts";

it("find focuses the search once per ask and answers it", () => {
  const s = Story.start(PullRequestsView, { theme: "dark", findRequest: 3 });
  // Only the find asks; the page's own key listeners stay on throughout.
  const finds = () => s.subscriptions.filter((key) => key.startsWith("find:"));
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("list").keepPending("restored");
  assert.deepStrictEqual(finds(), ["find::3"]);
  s.subscription("find::3", PullRequestsMessage.ReceivedFindRequest({ seq: 3 }))
    .emitted(PullRequestsEvents.HandledFindRequest({ seq: 3 }))
    .expectExact(HtmlCommand.Focus, HtmlCommand.Select)
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(HtmlCommand.Select, { found: true })
    // The shell drops the ask once handled, so nothing is left to repeat.
    .props((props) => ({ ...props, findRequest: null }));
  assert.deepStrictEqual(finds(), []);
  s.props((props) => ({ ...props, findRequest: 4 }));
  assert.deepStrictEqual(finds(), ["find::4"]);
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

it.effect("a Close dragged across rows closes each open row it crossed, in one batch", () =>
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
    const keyOf = (number: number) => {
      const entry = answer.entries.find((candidate) => candidate.number === number);
      return entry === undefined ? "" : pullRequestRefKey(entry);
    };
    const refOf = (number: number) =>
      answer.entries.flatMap((entry) => (entry.number === number ? [entryRef(entry)] : []));

    // A press that never leaves its row is a click: no batch.
    s.send(PullRequestsMessage.StartedCloseSweep({ key: keyOf(142) }));
    s.send(PullRequestsMessage.ReleasedCloseSweep());
    assert.deepStrictEqual(s.pending, []);

    s.send(PullRequestsMessage.StartedCloseSweep({ key: keyOf(142) }));
    s.send(PullRequestsMessage.SweptToRow({ key: keyOf(138) }));
    s.send(PullRequestsMessage.ReleasedCloseSweep());
    assert.deepStrictEqual(s.pending[0]?.command.args, {
      references: [...refOf(142), ...refOf(138)],
    });
    s.resolve(
      CloseBatch,
      PullRequestsMessage.SucceededCloseBatch({
        closed: refOf(142),
        failures: [{ number: 138, reason: null }],
        batch: [...refOf(142), ...refOf(138)],
      }),
    );
    // The closed row shows closed at once; the one that failed stays open.
    assert.deepStrictEqual(s.model.overrides[keyOf(142)]?.state, "closed");
    assert.strictEqual(s.model.overrides[keyOf(138)], undefined);
    assert.deepStrictEqual(s.model.rowActions, {});
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
