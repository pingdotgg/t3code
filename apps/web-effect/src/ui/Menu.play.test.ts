import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Menu from "./Menu.ts";
import * as Tooltip from "./Tooltip.ts";

const Msg = UiSchema.TaggedEnum({ Opened: {}, Closed: {} });

// A menu trigger inside a tooltip, as the details card's split buttons draw it.
const TooltipMenu = Html.component({
  name: "TooltipMenu",
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Msg,
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: ($) => $.evolve({ open: true }),
    Closed: ($) => $.evolve({ open: false }),
  },
  view: (h, model) =>
    Menu.Root(h, {
      key: "menu",
      props: { open: model.open, items: [{ value: "a", label: "Alpha" }] },
      onEmit: Menu.events(h, { onOpen: () => Msg.Opened(), onClose: () => Msg.Closed() }),
      view: (menu) =>
        h.div.children(
          Tooltip.Trigger(h, {
            key: "tip",
            label: "Choose",
            control: menu.trigger({ element: h.button }).attr("aria-label", "Choose"),
          }),
          Menu.Popup(h, menu).children(Menu.Item(h, menu, { value: "a" }).children("Alpha")),
        ),
    }),
});

const testLayer = Layer.mergeAll(TestGlobalEvents.layer).pipe(Layer.provideMerge(TestHost.layer()));

it.effect("a menu trigger inside a tooltip stays the menu's anchor once it opens", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(TooltipMenu, {});
    const choose = HtmlLocator.role("button", { name: "Choose" });
    // The tooltip shows first, so pressing the trigger also closes it and redraws the trigger.
    yield* play.fire(choose, "focus", { focusVisible: true });
    yield* play.click(choose);
    yield* play.expect(HtmlLocator.role("menu")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Choose", expanded: true })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an open menu's positioner hides while its trigger is scrolled out of view", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(TooltipMenu, {});
    yield* play.click(HtmlLocator.role("button", { name: "Choose" }));
    yield* play
      .expect(
        Locator.and(
          Locator.attr("data-slot", "popup-positioner"),
          Locator.className("data-anchor-hidden:opacity-0"),
        ),
      )
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);
