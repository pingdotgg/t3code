import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProviderIcon } from "./providerIcons.ts";

const Host = Html.component({
  name: "ProviderIconHost",
  props: Schema.Struct({ driver: Schema.String, displayName: Schema.String }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: {},
  view: (h) => h.div.children(ProviderIcon(h, { ...h.props, size: 20 })),
});

it.effect(
  "a custom endpoint's initials keep a flag or a joined emoji whole, as apps/web (#50979)",
  () =>
    Effect.gen(function* () {
      const flag = yield* HtmlScene.make(Host, {
        driver: "openaiCompatible",
        displayName: "🇯🇵 Tokyo",
      });
      flag.expect(Locator.text("🇯🇵T")).toExist();
      const family = yield* HtmlScene.make(Host, {
        driver: "someUnknownDriver",
        displayName: "👨‍👩‍👧 Home",
      });
      family.expect(Locator.text("👨‍👩‍👧H")).toExist();
    }),
);
