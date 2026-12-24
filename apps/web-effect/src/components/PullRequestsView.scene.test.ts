import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { pullRequestListAnswer } from "../../testkit/fixtures/SourceControl.ts";
import { ObserveInView, PullRequestsView } from "./PullRequestsView.ts";
import { AppClock } from "../lib/appClock.ts";

const list = HtmlLocator.role("listbox", { name: "Pull requests" });
const row = (number: number) => HtmlLocator.role("button", { name: new RegExp(`^#${number} `) });

it.effect(
  "a row reads its title before its number and what it waits on, and a rule separates the rows, as apps/web (#53225, #53307)",
  () =>
    Effect.gen(function* () {
      const answer = pullRequestListAnswer({ state: "open" });
      const first = answer.entries[0];
      if (first === undefined) return;
      const s = yield* HtmlScene.make(PullRequestsView, { theme: "dark" });
      s.shared(AppClock, "2026-12-03T12:00:00.000Z");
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
      // Each open row says what it waits on, in words, inside its checks popover's trigger.
      s.expect(Locator.inside(row(138), Locator.attr("data-pull-request-row-status")))
        .toExist()
        .expect(Locator.inside(row(142), Locator.attr("data-pull-request-row-status")))
        .toExist();
    }),
);
