import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { messagesFor } from "../../i18n/messages.ts";
import { PullRequestMiniList } from "./sidebarLinkedItems.ts";

const link = (number: number, headBranch: string, baseBranch: string): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  source: "manual",
  linkedAt: "2026-01-01T00:00:00.000Z",
  snapshot: {
    state: "open",
    title: `Change ${number}`,
    headBranch,
    baseBranch,
    isDraft: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    syncedAt: "2026-01-01T00:00:00.000Z",
  },
  stack: null,
});

const MiniList = Html.component({
  name: "MiniList",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.children(
      PullRequestMiniList(
        h,
        messagesFor("en"),
        { pullRequests: [link(2, "b", "a"), link(1, "a", "main"), link(9, "solo", "main")] },
        "",
      ),
    ),
});

it.effect("gathers a stack's pull requests under one Stack heading, as apps/web (#53568)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MiniList, {});
    s.expect(Locator.attr("data-pull-request-stack"))
      .toHaveCount(1)
      .expect(
        Locator.inside(
          Locator.attr("data-pull-request-stack"),
          Locator.text("2 pull requests", { exact: false }),
        ),
      )
      .toExist()
      .expect(
        Locator.inside(
          Locator.attr("data-pull-request-stack"),
          Locator.text("#9", { exact: false }),
        ),
      )
      .toBeAbsent();
  }),
);
