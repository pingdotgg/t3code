import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import * as Toast from "../../ui/Toast.ts";
import { NotebookPreview } from "./NotebookPreview.ts";

const notebook = JSON.stringify({
  nbformat: 4,
  metadata: {},
  cells: [
    {
      cell_type: "markdown",
      source: [
        "# Results\n",
        "![remote chart](https://example.com/chart.png)\n",
        '<img src="https://example.com/raw.png" alt="raw">\n',
        "\n",
        "See [the docs](https://example.com/docs).",
      ],
    },
  ],
});

const Host = Html.component({
  name: "NotebookPreviewHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              NotebookPreview(h, {
                props: { text: notebook, sizeBytes: notebook.length, theme: "light" },
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live("a notebook Markdown cell loads no remote image and links nowhere, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    yield* Effect.promise(() =>
      expectElement
        .poll(() => container.textContent ?? "", { timeout: 20_000 })
        .toContain("See the docs."),
    );
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    // An image stands as its alt text.
    expect(container.textContent).toContain("remote chart");
  }).pipe(Effect.provide(makeBrowserApp())),
);
