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
    yield* play.fire(HtmlLocator.role("button", { name: "t3" }), "pointerenter", {
      pointerType: "mouse",
      x: 1,
      y: 1,
    });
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
