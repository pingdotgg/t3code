import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { FeedbackRequestCard } from "./RequestCards.ts";

const Hosted = Html.component({
  name: "HostedFeedbackRequestCard",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        FeedbackRequestCard(h, {
          props: {
            _tag: "FeedbackRequest",
            id: TurnItemId.make("feedback-1"),
            threadId: ThreadId.make("thread-1"),
            fields: [{ label: "Subject", value: "Sample subject" }],
            traceSummary: "",
            conversationHint: null,
            outcome: "sent",
            pending: false,
            statusLabel: "Sent",
            canAnswer: true,
          },
        }),
    }),
});

// apps/web: a settled report is a button, so it opens from the keyboard as from a click.
it.effect("a sent report is a button that opens and closes its preview (#52937)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, {});
    const toggle = HtmlLocator.role("button", { name: "Feedback for the T3 team · Sent" });
    yield* play.expect(toggle).toHaveAttribute("aria-expanded", "false");
    yield* play.expect(Locator.text("Sample subject", { exact: true })).toBeAbsent();
    yield* play.click(toggle);
    yield* play.expect(toggle).toHaveAttribute("aria-expanded", "true");
    yield* play.expect(Locator.text("Sample subject", { exact: true })).toExist();
    yield* play.click(toggle);
    yield* play.expect(toggle).toHaveAttribute("aria-expanded", "false");
  }).pipe(Effect.provide(LayersFixtures.makeTest({ url: "/" }))),
);

it.effect(
  "a pending report keeps its preview, consent and answers in one inner card, as apps/web (#53623)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FeedbackRequestCard, {
        _tag: "FeedbackRequest",
        id: TurnItemId.make("feedback-2"),
        threadId: ThreadId.make("thread-1"),
        fields: [{ label: "Subject", value: "Sample subject" }],
        traceSummary: "",
        conversationHint: null,
        outcome: "pending",
        pending: true,
        statusLabel: "",
        canAnswer: true,
      });
      s.shared(I18n, { locale: "en" })
        .expect(Locator.attr("data-feedback-consent", ""))
        .toHaveText(/Sample subject.*SendDon't send$/s);
    }),
);
