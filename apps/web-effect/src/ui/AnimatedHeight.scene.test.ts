import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as AnimatedHeight from "./AnimatedHeight.ts";

const Message = UiSchema.TaggedEnum({ ClickedMore: {} });

const Host = Html.component({
  name: "AnimatedHeightHost",
  props: Schema.Struct({}),
  model: Schema.Struct({ more: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ more: false }),
  update: { ClickedMore: ($) => $.evolve({ more: !$.model.more }) },
  view: (h, model) =>
    h.div.children(
      h.button.on("click", Message.ClickedMore()).children("More"),
      AnimatedHeight.Root(h, {
        children: [h.p.children("First"), model.more ? h.p.children("Second") : null],
      }),
    ),
});

it.effect("the box follows its content with one mount across content changes", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Host, {});
    s.expectMount(AnimatedHeight.FollowContentHeight({}))
      .expect(Locator.text("Second"))
      .toHaveCount(0)
      .click(HtmlLocator.role("button", { name: "More" }))
      .expect(Locator.inside(Locator.attr("data-slot", "animated-height"), Locator.text("Second")))
      .toExist();
  }),
);
