import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SourceControlApi from "../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../services/SourceControlApi.test-fixtures.ts";
import { TrackResizeDrag } from "./panel/resize.ts";
import { ObserveInView, PullRequestsView } from "./PullRequestsView.ts";

const list = HtmlLocator.role("listbox", { name: "Pull requests" });
const row = (number: number) => HtmlLocator.role("button", { name: new RegExp(`^#${number} `) });

it.effect("j and k move the picked row through the list", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const answer = yield* api.listPullRequests({ state: "open" });
    const s = yield* HtmlScene.make(PullRequestsView, { theme: "dark" });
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
      .loaded("partitions", { authored: [], reviewing: [] })
      // The marker under the toolbar that condenses the topbar once it scrolls away.
      .expectMount(ObserveInView({}))
      .keydown(list, "j")
      .expect(row(142))
      .toHaveAttribute("aria-current", "true")
      // The pick opens the detail panel, whose edge can be dragged.
      .expectMount(
        TrackResizeDrag({
          axis: "x",
          direction: -1,
          min: 360,
          max: 2400,
          siblingMin: 0,
          maxFraction: 0,
        }),
      )
      .keydown(list, "j")
      .expect(row(138))
      .toHaveAttribute("aria-current", "true")
      .expect(row(142))
      .toHaveAttribute("aria-current", false)
      .keydown(list, "k")
      .expect(row(142))
      .toHaveAttribute("aria-current", "true");
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);

it.effect(
  "a row reads its title before its number and what it waits on, and a rule separates the rows, as apps/web (#53225, #53307)",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const answer = yield* api.listPullRequests({ state: "open" });
      const first = answer.entries[0];
      if (first === undefined) return;
      const s = yield* HtmlScene.make(PullRequestsView, { theme: "dark" });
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
        .loaded("partitions", { authored: [], reviewing: [] })
        .expectMount(ObserveInView({}))
        .expect(row(first.number))
        .toHaveText(
          new RegExp(`^${first.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#${first.number}`),
        )
        .expect(Locator.inside(list, Locator.attr("data-slot", "separator")))
        .toExist();
      // Each open row says what it waits on, in words.
      s.expect(Locator.inside(row(138), Locator.attr("data-pull-request-row-status")))
        .toHaveText("Checks failing")
        .expect(Locator.inside(row(142), Locator.attr("data-pull-request-row-status")))
        .toHaveText("Ready to merge");
    }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
