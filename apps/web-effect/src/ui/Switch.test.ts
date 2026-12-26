import * as Html from "effect/ui/html/Html";
import * as HtmlServer from "effect/ui/html/HtmlServer";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Switch } from "./index.ts";

const MixedSwitch = Html.component({
  name: "MixedSwitch",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Switch(h, { checked: false, mixed: true, label: "Writer model" }),
});

it.effect("a mixed switch reports aria-checked mixed, as apps/web (#53845)", () =>
  Effect.gen(function* () {
    const { html } = yield* HtmlServer.renderToHtml(MixedSwitch, {});
    const root = /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? "";
    assert.include(root, 'aria-checked="mixed"');
    assert.include(root, "data-mixed");
  }),
);
