import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { HoverIntent, TrackHoverIntent } from "./hoverIntent.ts";
import * as PreviewCard from "./PreviewCard.ts";
import * as Tooltip from "./Tooltip.ts";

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
    yield* play.expect(Locator.text("Card for row-a")).toExist();
    // The pointer leaves Row A into the safe polygon and passes over Row B on its way.
    yield* play.mounted(TrackHoverIntent, HoverIntent.Departed());
    yield* play.fire(HtmlLocator.role("link", { name: "Row B" }), "pointerenter", hover);
    yield* play.expect(Locator.text("Card for row-a")).toExist();
    // It left the polygon while resting on Row B, which takes the card.
    yield* play.mounted(TrackHoverIntent, HoverIntent.Left({ over: "row-b" }));
    yield* play.expect(Locator.text("Card for row-b")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a hover card closes once the pointer leaves the safe polygon over nothing", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Rows, {});
    yield* play.mounted(TrackHoverIntent, HoverIntent.Departed());
    yield* play.mounted(TrackHoverIntent, HoverIntent.Left({ over: null }));
    yield* play.expect(Locator.text("Card for")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

// Two tooltips in one group, where hovering the second takes over from the first at once.
const Tips = Html.component({
  name: "Tips",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    Tooltip.Provider(h, {
      key: "tips",
      props: {},
      view: () =>
        h.div.children(
          Tooltip.Trigger(h, {
            key: "a",
            label: "First tip",
            side: "right",
            popupClass: "tip-a",
            render: (trigger) => trigger(h.button).children("First"),
          }),
          Tooltip.Trigger(h, {
            key: "b",
            label: "Second tip",
            render: (trigger) => trigger(h.button).children("Second"),
          }),
        ),
    }),
});

it.effect(
  "a tooltip crossed toward diagonally stays open until the pointer leaves the polygon",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Tips, {});
      const first = HtmlLocator.role("button", { name: "First" });
      // The popup is kept while closed, for its fade-out.
      const firstTip = (state: "data-open" | "data-closed") =>
        Locator.and(Locator.className("tip-a"), Locator.attr(state));
      yield* play.fire(first, "pointerenter", hover);
      yield* play.fire(first, "pointermove", hover);
      yield* TestClock.adjust("600 millis");
      yield* play.expect(firstTip("data-open")).toExist();
      yield* play.mounted(TrackHoverIntent, HoverIntent.Departed());
      yield* play.fire(first, "pointerleave", hover);
      // Passing over the group's next trigger doesn't close the tooltip the pointer is heading to.
      yield* play.fire(HtmlLocator.role("button", { name: "Second" }), "pointerenter", hover);
      yield* play.expect(firstTip("data-open")).toExist();
      yield* play.mounted(
        Locator.className("tip-a"),
        TrackHoverIntent,
        HoverIntent.Left({ over: null }),
      );
      yield* play.expect(firstTip("data-closed")).toExist();
    }).pipe(Effect.provide(testLayer)),
);
