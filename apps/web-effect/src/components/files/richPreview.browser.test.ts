import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { MermaidFilePreview } from "./richPreview.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const Host = Html.component({
  name: "MermaidFilePreviewHost",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        h.div.children(
          h.p.children("Outside the preview"),
          MermaidFilePreview(h, { props: { text: h.props.text } }),
        ),
    }),
});

it.live("select all in a Mermaid preview selects only the diagram, as apps/web (#70300)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    // A diagram with markup is refused before Mermaid loads, which keeps the test offline.
    yield* Layer.build(BrowserHost.mount(Host, { text: "graph TD\n  A[<b>x</b>]" }, container));
    const notice = page.getByRole("alert");
    yield* Effect.promise(() => expectElement.element(notice).toBeVisible());
    notice.element().focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}"));
    const selected = document.getSelection()?.toString() ?? "";
    expect(selected).toContain("This diagram contains resource URLs");
    expect(selected).not.toContain("Outside the preview");
  }).pipe(Effect.provide(makeBrowserApp())),
);
