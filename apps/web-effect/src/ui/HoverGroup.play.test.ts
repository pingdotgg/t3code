import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { HoverGroup } from "./HoverGroup.ts";
import * as PreviewCard from "./PreviewCard.ts";
import * as Tooltip from "./Tooltip.ts";

const testLayer = Layer.mergeAll(TestGlobalEvents.layer, HoverGroup.layer).pipe(
  Layer.provideMerge(TestHost.layer()),
);

const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);

const tips = (h: Html.H<never>) =>
  ids.map((id) =>
    Tooltip.Trigger(h, {
      key: id,
      label: `${id} tip`,
      render: (trigger) => trigger(h.button).children(id),
    }),
  );

const Grouped = Html.component({
  name: "Grouped",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    Tooltip.Provider(h, { key: "group", props: {}, view: () => h.div.children(tips(h)) }),
});

const Ungrouped = Html.component({
  name: "Ungrouped",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: {},
  view: (h) => h.div.children(tips(h)),
});

/** The instances whose Model or props changed after `from`: the ones that drew again. */
const redrawnAfter = (log: ReadonlyArray<{ readonly _tag: string }>, from: number) =>
  new Set(
    log
      .slice(from)
      .flatMap((entry) =>
        (entry._tag === "Update" || entry._tag === "PropsChanged") && "path" in entry
          ? [String(entry.path)]
          : [],
      ),
  );

// Measured before the HoverGroup: the kit's group state reached all 20 tooltips of a group, 23
// instances in all. Now only the tooltip that opens draws again.
it.effect.each([
  { name: "a group", component: Grouped },
  { name: "no group", component: Ungrouped },
])("opening one of 20 tooltips in $name redraws only that tooltip", ({ component }) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(component, {});
    const from = play.root.log().length;
    for (const type of ["pointerenter", "pointermove"]) {
      yield* play.fire(HtmlLocator.role("button", { name: "t3" }), type, {
        pointerType: "mouse",
        x: 1,
        y: 1,
      });
    }
    yield* TestClock.adjust("600 millis");
    yield* play.expect(Locator.text("t3 tip")).toExist();
    const redrawn = [...redrawnAfter(play.root.log(), from)];
    assert.isTrue(redrawn.length > 0);
    assert.deepStrictEqual(
      redrawn.filter((path) => !path.includes("/Tooltip[t3]")),
      [],
    );
  }).pipe(Effect.provide(testLayer)),
);

const CardMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: { triggerId: Schema.NullOr(Schema.String) },
  RequestedCloseCard: {},
});

// Two rows sharing one hover card, whose triggers ask the kit for a shorter delay than the card's.
const Rows = Html.component({
  name: "Rows",
  model: Schema.Struct({ open: Schema.Boolean, triggerId: Schema.NullOr(Schema.String) }),
  message: CardMessage,
}).make({
  init: () => ({ open: false, triggerId: null }),
  update: {
    RequestedOpenCard: ($, { triggerId }) => $.evolve({ open: true, triggerId }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
  },
  view: (h, model) =>
    PreviewCard.Root(h, {
      key: "card",
      props: { open: model.open, triggerId: model.triggerId, id: "rows-card" },
      onEmit: (event) =>
        event._tag === "RequestedOpen"
          ? CardMessage.RequestedOpenCard({ triggerId: event.triggerId })
          : event._tag === "RequestedClose"
            ? CardMessage.RequestedCloseCard()
            : undefined,
      view: (previewCard) =>
        h.div.children(
          ["row-a", "row-b"].map((id) =>
            previewCard
              .trigger({ element: h.a.key(id).attr("id", id).attr("href", `#${id}`), delay: 200 })
              .children(id),
          ),
          h.button.on("click", CardMessage.RequestedCloseCard()).children("Close card"),
          PreviewCard.Content(h, previewCard, { children: [`Card for ${model.triggerId}`] }),
        ),
    }),
});

const row = (name: string) => HtmlLocator.role("link", { name });
const enter = { pointerType: "mouse", x: 1, y: 1 };

it.effect("a hover card opens at once within 400ms of the shared popup closing", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Rows, {});
    yield* play.fire(row("row-a"), "pointerenter", enter);
    yield* TestClock.adjust("600 millis");
    yield* play.expect(Locator.text("Card for row-a")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Close card" }));
    yield* play.expect(Locator.text("Card for row-a")).toBeAbsent();
    yield* TestClock.adjust("300 millis");
    yield* play.fire(row("row-b"), "pointerenter", enter);
    yield* play.expect(Locator.text("Card for row-b")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a cold hover card waits apps/web's 600ms, whatever its trigger asks of the kit", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Rows, {});
    yield* play.fire(row("row-a"), "pointerenter", enter);
    yield* TestClock.adjust("599 millis");
    yield* play.expect(Locator.text("Card for")).toBeAbsent();
    yield* TestClock.adjust("1 millis");
    yield* play.expect(Locator.text("Card for row-a")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

// A loaded CI runner painted two popups at once: a popup that took longer than the claim's lapse
// to show lost its claim but still opened, so the next claim showed beside it at once.
it.effect("a slow popup keeps its claim, so the next one still waits for it to go", () =>
  Effect.gen(function* () {
    const group = yield* HoverGroup;
    assert.isTrue(yield* group.claim("card"));
    // The card shows only after a while, as on a loaded machine.
    yield* TestClock.adjust("200 millis");
    yield* group.show("card");
    let tipClaimed = false;
    yield* group.claim("tip").pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          tipClaimed = true;
        }),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust("10 millis");
    assert.isFalse(tipClaimed, "the tooltip showed while the card was still up");
    yield* group.release("card");
    yield* TestClock.adjust("10 millis");
    assert.isTrue(tipClaimed);
  }).pipe(Effect.provide(testLayer)),
);
