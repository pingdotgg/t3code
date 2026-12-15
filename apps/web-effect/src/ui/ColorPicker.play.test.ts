import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { ColorPicker } from "./ColorPicker.ts";

// A parent that keeps what the picker reports: `previewed` while a drag runs, `value` once picked.
const Msg = UiSchema.TaggedEnum({
  Moved: { color: Schema.String },
  Picked: { color: Schema.String },
});

const Harness = Html.component({
  name: "ColorPickerHarness",
  model: Schema.Struct({ value: Schema.String, previewed: Schema.NullOr(Schema.String) }),
  message: Msg,
  events: Msg,
}).make({
  init: () => ({ value: "#ff0000", previewed: null }),
  update: {
    Moved: ($, { color }) => $.evolve({ previewed: color }).emit(Msg.Moved({ color })),
    Picked: ($, { color }) =>
      $.evolve({ value: color, previewed: null }).emit(Msg.Picked({ color })),
  },
  view: (h, model) =>
    h.div.children(
      ColorPicker(h, {
        key: "picker",
        props: { label: "Accent", value: model.previewed ?? model.value, id: "accent" },
        onEmit: (event) =>
          event._tag === "MovedColor"
            ? Msg.Moved({ color: event.color })
            : Msg.Picked({ color: event.color }),
      }),
    ),
});

// TestHost has no layout: the plane and the hue track are 100px boxes at the origin, and the
// thumbs sit off them unless a test places one.
const rect = (left: number, top: number, width: number, height: number) => ({
  x: left,
  y: top,
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});
const box = rect(0, 0, 100, 100);
// TestHost's elements keep what the renderer set in `attrs`.
const slotOf = (element: unknown) =>
  Predicate.hasProperty(element, "attrs") && Predicate.isObject(element.attrs)
    ? Reflect.get(element.attrs, "data-slot")
    : undefined;
const layerWith = (thumb: ReturnType<typeof rect>) =>
  Layer.mergeAll(
    TestGlobalEvents.layer,
    TestHtmlHost.layer({
      measure: (element) => (String(slotOf(element)).endsWith("thumb") ? thumb : box),
    }),
  ).pipe(Layer.provideMerge(TestHost.layer()));
const testLayer = layerWith(rect(-100, -100, 12, 12));

const pointer = (x: number, y: number) => ({
  button: 0,
  x,
  y,
  pointerId: 1,
  pointerType: "mouse" as const,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
});

const plane = HtmlLocator.label("Accent saturation and brightness");
const saturation = HtmlLocator.label("Accent saturation");

it.effect("a press on the plane picks there and keeps focus on it, so arrow keys fine-tune", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    // Top-left is white; the press focuses the plane's saturation axis.
    yield* play.fire(plane, "pointerdown", pointer(0, 0));
    yield* play.fire(plane, "pointerup", pointer(0, 0));
    yield* play.expect(saturation).toBeFocused();
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#ffffff" }));

    yield* play.press("ArrowRight");
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#fffafa" }));
    yield* play.press("End");
    // The hue survives white, so full saturation brings back red.
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#ff0000" }));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a drag previews each move and picks once, where it lets go", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    yield* play.fire(plane, "pointerdown", pointer(100, 0));
    yield* play.fire(plane, "pointermove", pointer(100, 50));
    yield* play.fire(plane, "pointerup", pointer(100, 50));
    assert.deepStrictEqual(
      play.root.emitted.map((event) => event._tag),
      ["Moved", "Moved", "Picked"],
    );
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#800000" }));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the hue slider steps with arrows, by ten with Shift, and wraps", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Harness, {});
    const hue = HtmlLocator.role("slider", { name: "Accent hue" });
    yield* play.keydown(hue, "ArrowLeft");
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#ff0004" }));
    yield* play.keydown(hue, "ArrowRight", { shift: true });
    assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#ff2600" }));
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "grabbing the plane's thumb keeps the colour and drags it from where it was held, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Harness, {});
      // Red's thumb sits in the top-right corner; it is grabbed 2px from its left edge.
      yield* play.fire(plane, "pointerdown", pointer(90, 4));
      assert.deepStrictEqual(play.root.emitted, []);
      // Its travel is the plane less the thumb: 44px down is half of the 88px it can move.
      yield* play.fire(plane, "pointermove", pointer(90, 48));
      yield* play.fire(plane, "pointerup", pointer(90, 48));
      assert.deepStrictEqual(play.root.emitted.at(-1), Msg.Picked({ color: "#800000" }));
    }).pipe(Effect.provide(layerWith(rect(88, 0, 12, 12)))),
);
