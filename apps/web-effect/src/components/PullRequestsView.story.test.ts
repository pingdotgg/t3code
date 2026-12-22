import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PersistStoredValue } from "../lib/storage.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../services/SourceControlApi.test-fixtures.ts";
import { selectedOf } from "./pullRequest/pullRequestList.ts";
import { entryRef } from "./pullRequest/pullRequestListQueries.ts";
import {
  CloseBatch,
  overridePatch,
  PullRequestsEvents,
  PullRequestsMessage,
  PullRequestsView,
} from "./PullRequestsView.ts";
import { pullRequestRefKey } from "./pullRequest/pullRequestRef.ts";
import { ReloadPullRequestList } from "./pullRequest/pullRequestListQueries.ts";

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

it("the list reads again when an environment's server refreshed its pull requests", () => {
  const environmentId = EnvironmentId.make("build-box");
  const s = Story.start(PullRequestsView, {
    theme: "dark",
    environments: [{ environmentId, label: "Build box", primary: false, projectIds: [] }],
  });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("list").keepPending("restored");
  assert.include(s.subscriptions, "pr-list-refreshes::build-box");
  s.subscription("pr-list-refreshes::build-box", PullRequestsMessage.ReceivedRefreshSignal())
    .expectExact(ReloadPullRequestList)
    .resolve(ReloadPullRequestList, Component.noop);
});

it.effect("the open pull request's link goes up for the palette's copy row, none once hidden", () =>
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
    const copies = () => s.subscriptions.filter((key) => key.startsWith("panel-copy:"));
    assert.deepStrictEqual(copies(), ["panel-copy::null"]);
    const [entry] = answer.entries;
    assert.isDefined(entry);
    s.send(PullRequestsMessage.SelectedPullRequest({ reference: entryRef(entry) }));
    // Story keys escape a colon in the subscription's name as two.
    const key = `panel-copy::${entry.url.replaceAll(":", "::")}`;
    assert.deepStrictEqual(copies(), [key]);
    s.subscription(key, PullRequestsMessage.ResolvedPanelCopy({ url: entry.url })).emitted(
      PullRequestsEvents.ChangedPanelCopy({ url: entry.url }),
    );
    s.send(PullRequestsMessage.ToggledRightPanel());
    assert.deepStrictEqual(copies(), ["panel-copy::null"]);
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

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

    // A sweep dragged out of the list to one side closes nothing on release, as apps/web.
    s.send(PullRequestsMessage.StartedCloseSweep({ key: keyOf(142) }));
    s.send(PullRequestsMessage.SweptToRow({ key: keyOf(138) }));
    s.send(PullRequestsMessage.MovedCloseSweepSideways({ outside: true }));
    s.send(PullRequestsMessage.ReleasedCloseSweep());
    assert.deepStrictEqual(s.pending, []);
    assert.isNull(s.model.sweep);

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

it("saved views keep apps/web's shape, show as modified, and update or rename in place", () => {
  const s = Story.start(PullRequestsView, { theme: "dark" });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("restored").keepPending("list");
  const persisted = () => s.pending.filter((entry) => entry.command.name === "PersistStoredValue");
  const settle = () => {
    for (const _ of persisted()) s.resolve(PersistStoredValue, Component.noop);
  };

  s.send(PullRequestsMessage.PressedSaveView());
  s.send(PullRequestsMessage.UpdatedViewName({ value: "Mine" }));
  s.send(PullRequestsMessage.ConfirmedSaveView());
  assert.deepStrictEqual(persisted()[0]?.command.args, {
    key: "t3.pullRequests.savedViews",
    value: JSON.stringify([
      { id: "view-1-mine", name: "Mine", preferences: { involvement: "all", state: "open" } },
    ]),
  });
  settle();

  // A changed filter keeps the view picked, marked as modified, until it is updated.
  s.send(PullRequestsMessage.PickedSort({ sort: "newest" }));
  settle();
  s.send(PullRequestsMessage.PressedUpdateView());
  assert.deepStrictEqual(s.model.savedViews[0]?.preferences, {
    involvement: "all",
    state: "open",
    sort: "newest",
  });
  settle();

  s.send(PullRequestsMessage.PressedRenameView());
  s.send(PullRequestsMessage.UpdatedViewName({ value: "Newest first" }));
  s.send(PullRequestsMessage.ConfirmedSaveView());
  assert.deepStrictEqual(
    s.model.savedViews.map((view) => [view.id, view.name]),
    [["view-1-mine", "Newest first"]],
  );
  settle();
});

it("a view the list matched stays chosen, as modified, after a filter changes, as apps/web (#62182)", () => {
  const stored = JSON.stringify([
    { id: "view-1-mine", name: "Mine", preferences: { involvement: "all", state: "open" } },
  ]);
  const storage = {
    getItem: (key: string) => (key === "t3.pullRequests.savedViews" ? stored : null),
  };
  vi.stubGlobal("window", { localStorage: storage });
  try {
    const s = Story.start(PullRequestsView, { theme: "dark" });
    s.resolve(HtmlCommand.Focus, { found: true }).keepPending("restored").keepPending("list");
    s.send(PullRequestsMessage.PickedSort({ sort: "newest" }));
    s.resolve(PersistStoredValue, Component.noop);
    assert.strictEqual(s.model.activeViewId, "view-1-mine");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the topbar condenses once the toolbar scrolls away, and its search closes as it returns", () => {
  const s = Story.start(PullRequestsView, { theme: "dark" });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("list").keepPending("restored");
  s.send(PullRequestsMessage.ChangedToolbarInView({ inView: false }));
  assert.isTrue(s.model.condensed);
  s.send(PullRequestsMessage.PressedTopbarSearch());
  assert.isTrue(s.model.topbarSearchOpen);
  s.send(PullRequestsMessage.ChangedToolbarInView({ inView: true }));
  assert.deepStrictEqual([s.model.condensed, s.model.topbarSearchOpen], [false, false]);
});

it("a pasted pull request URL opens it instead of searching its text, as apps/web (#53159)", () => {
  const environmentId = EnvironmentId.make("build-box");
  const s = Story.start(PullRequestsView, {
    theme: "dark",
    environments: [{ environmentId, label: "Build box", primary: true, projectIds: [] }],
  });
  s.resolve(HtmlCommand.Focus, { found: true }).keepPending("restored").keepPending("list");
  const url = "https://github.com/pingdotgg/t3code/pull/142";
  s.send(PullRequestsMessage.PastedQuery({ query: url }));
  const resolve = s.pending.find(
    (entry) => entry.command.name === "pullRequests/ResolvePullRequestLink",
  );
  assert.deepInclude(resolve?.command.args, { url, environmentIds: [environmentId] });
  for (const pending of s.pending) s.keepPending(pending.command);
  const reference = {
    environmentId,
    projectId: ProjectId.make("project-1"),
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 142,
  };
  s.send(PullRequestsMessage.ResolvedPullRequestLink({ reference, url }));
  assert.isUndefined(s.model.localRoute.search.q);
  assert.deepStrictEqual(selectedOf(s.model.localRoute.search), reference);
  assert.isNull(s.model.panelReveal ?? null);

  // A pasted link to a comment opens the pull request on it, as apps/web's revealUrl.
  const commentUrl = `${url}#issuecomment-1`;
  for (const pending of s.pending) s.keepPending(pending.command);
  s.keepPending("restored").send(
    PullRequestsMessage.ResolvedPullRequestLink({ reference, url: commentUrl }),
  );
  assert.deepInclude(s.model.panelReveal, { seq: 1, url: commentUrl });
});

it.effect(
  "a detail read's merge conflict shows on its list row without a second refresh, as apps/web (#54666)",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const answer = yield* api.listPullRequests({ state: "open" });
      const listed = answer.entries.find((entry) => entry.state === "open");
      assert.isDefined(listed);
      if (listed === undefined) return;
      const entry = { ...listed, mergeability: "unknown" as const };
      const observed = {
        state: "open" as const,
        mergeability: "conflicting" as const,
        headBranch: entry.headBranch,
        baseBranch: entry.baseBranch,
        updatedAt: entry.updatedAt,
      };
      const override = { state: "open" as const, isDraft: null, title: "" };
      const patch = (next: typeof observed) =>
        overridePatch({ [pullRequestRefKey(entry)]: { ...override, observed: next } })(entry);
      assert.strictEqual(patch(observed).mergeability, "conflicting");
      // A verdict read for another head branch is not this row's.
      assert.strictEqual(patch({ ...observed, headBranch: "other" }).mergeability, "unknown");
    }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
