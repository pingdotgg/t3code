import { Component } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { LargeTextPreview } from "./LargeTextPreview.ts";

const LINES = 30_000;
const text = Array.from(
  { length: LINES },
  (_, index) => `  package-${index}: { version: 1.0.${index}, resolution: sha512 }\n`,
).join("");
const MEGABYTE = 1024 * 1024;

const Host = Html.component({
  name: "LargeTextPreviewHost",
  props: Schema.Struct({ url: Schema.String }),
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
              h.div.class("flex h-[400px] w-[600px] flex-col").children(
                LargeTextPreview(h, {
                  props: {
                    url: h.props.url,
                    name: "pnpm-lock.yaml",
                    preview: text.slice(0, MEGABYTE),
                    sizeBytes: text.length,
                    theme: "dark",
                    wrap: false,
                    delimiter: null,
                    markdownCwd: null,
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const renderedLines = (container: Element) =>
  [...container.querySelectorAll("diffs-container")].flatMap((file) => [
    ...(file.shadowRoot?.querySelectorAll("[data-line]") ?? []),
  ]);

it.live("draws only the lines in view of a large file, and all of it once downloaded", () =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([text]))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, { url }, container));

    yield* Effect.promise(() =>
      expectElement
        .poll(() => renderedLines(container).length, { timeout: 20_000 })
        .toBeGreaterThan(0),
    );
    const scroller = container.querySelector<HTMLElement>('[aria-label="File contents"]');
    expect(scroller).not.toBeNull();
    // The whole file arrived: the scroll range covers every line, not the first megabyte's.
    yield* Effect.promise(() =>
      expectElement
        .poll(() => scroller?.scrollHeight ?? 0, { timeout: 20_000 })
        .toBeGreaterThan(LINES * 15),
    );
    expect(renderedLines(container).length).toBeLessThan(500);

    scroller?.scrollTo({ top: scroller.scrollHeight });
    yield* Effect.promise(() =>
      expectElement
        .poll(
          () =>
            renderedLines(container).some((line) =>
              line.textContent?.includes(`package-${LINES - 1}:`),
            ),
          { timeout: 20_000 },
        )
        .toBe(true),
    );
    expect(renderedLines(container).length).toBeLessThan(500);

    // A hidden panel tab keeps its view: showing it again draws the same lines where they were.
    const top = scroller?.scrollTop ?? 0;
    const file = container.querySelector("diffs-container");
    container.hidden = true;
    yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    container.hidden = false;
    yield* Effect.promise(() =>
      expectElement
        .poll(() => renderedLines(container).length, { timeout: 20_000 })
        .toBeGreaterThan(0),
    );
    expect(container.querySelector('[aria-label="File contents"]')).toBe(scroller);
    expect(container.querySelector("diffs-container")).toBe(file);
    expect(scroller?.scrollTop).toBe(top);
  }).pipe(
    Effect.provide(Layer.merge(ThreadApiFixtures.layerMemory, DesktopShell.layerFor(undefined))),
  ),
);
