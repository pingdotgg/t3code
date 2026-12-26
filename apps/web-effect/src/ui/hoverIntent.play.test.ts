import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { HoverIntent, TrackHoverIntent } from "./hoverIntent.ts";
import * as PreviewCard from "./PreviewCard.ts";

const testLayer = TestGlobalEvents.layer.pipe(Layer.provideMerge(TestHost.layer()));

const hover = { pointerType: "mouse", x: 10, y: 10 };

const CardMsg = UiSchema.TaggedEnum({
  RequestedOpenCard: { triggerId: Schema.NullOr(Schema.String) },
  RequestedCloseCard: {},
});

// Two rows sharing one hover card, as the sidebar's thread rows do.
const Rows = Html.component({
  name: "Rows",
  model: Schema.Struct({ open: Schema.Boolean, triggerId: Schema.NullOr(Schema.String) }),
  message: CardMsg,
}).make({
  init: () => ({ open: true, triggerId: "row-a" }),
  update: {
    RequestedOpenCard: ($, { triggerId }) => $.evolve({ open: true, triggerId }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
  },
  view: (h, model) =>
    PreviewCard.Root(h, {
      key: "card",
      props: { open: model.open, triggerId: model.triggerId, id: "rows-card", side: "right" },
      onEmit: (event) =>
        event._tag === "RequestedOpen"
          ? CardMsg.RequestedOpenCard({ triggerId: event.triggerId })
          : event._tag === "RequestedClose"
            ? CardMsg.RequestedCloseCard()
            : undefined,
      view: (previewCard) =>
        h.div.children(
          previewCard
            .trigger({ element: h.a.attr("id", "row-a").attr("href", "#a") })
            .children("Row A"),
          previewCard
            .trigger({ element: h.a.attr("id", "row-b").attr("href", "#b") })
            .children("Row B"),
          PreviewCard.Content(h, previewCard, { children: [`Card for ${model.triggerId}`] }),
        ),
    }),
});

it.effect("a hover card crossed toward diagonally stays on its row, then follows the pointer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Rows, {});
    yield* play.expect(Locator.text("Card for row-a", { exact: false })).toExist();
    // The pointer leaves Row A into the safe polygon and passes over Row B on its way.
    yield* play.mounted(TrackHoverIntent, HoverIntent.Departed());
    yield* play.fire(HtmlLocator.role("link", { name: "Row B" }), "pointerenter", hover);
    yield* play.expect(Locator.text("Card for row-a", { exact: false })).toExist();
    // It left the polygon while resting on Row B, which takes the card.
    yield* play.mounted(TrackHoverIntent, HoverIntent.Left({ over: "row-b" }));
    yield* play.expect(Locator.text("Card for row-b", { exact: false })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a hover card closes once the pointer leaves the safe polygon over nothing", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Rows, {});
    yield* play.mounted(TrackHoverIntent, HoverIntent.Departed());
    yield* play.mounted(TrackHoverIntent, HoverIntent.Left({ over: null }));
    yield* play.expect(Locator.text("Card for", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);
