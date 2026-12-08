import { Component, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { LargeTextPreview } from "./LargeTextPreview.ts";

const PARAGRAPHS = 6_000;
const NEAR = 3;
const FAR = 5_500;
const text = Array.from(
  { length: PARAGRAPHS },
  (_, index) =>
    `Paragraph ${index} says ${index === NEAR || index === FAR ? "zanzibar" : "nothing"} worth finding here.\n\n`,
).join("");

const HostMessage = UiSchema.TaggedEnum({ PressedFind: {} });

// FilePreview's find shortcut, which bumps the request the preview passes down.
const Preview = Html.component({
  name: "ChunkedMarkdownPreview",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Number,
  message: HostMessage,
}).make({
  init: () => 0,
  update: { PressedFind: ($) => $.model + 1 },
  view: (h, findRequest) =>
    h.div
      .class("flex h-[400px] w-[600px] flex-col")
      .on(
        "keydown",
        ({ key, meta, ctrl }) =>
          key === "f" && (meta || ctrl) ? HostMessage.PressedFind() : undefined,
        { preventDefault: true },
      )
      .children(
        LargeTextPreview(h, {
          props: {
            url: h.props.url,
            name: "notes.md",
            preview: text,
            sizeBytes: text.length,
            theme: "light",
            wrap: false,
            delimiter: null,
            markdownCwd: "/repo",
            findRequest,
          },
        }),
      ),
});

const Host = Html.component({
  name: "ChunkedMarkdownHost",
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
            children: [Preview(h, { props: { url: h.props.url } })],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live("draws a large Markdown file in pieces, and finds a word in a piece not drawn", () =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob([text], { type: "text/markdown" }))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, { url }, container));

    const paragraph = (index: number) =>
      [...container.querySelectorAll("p")].find((element) =>
        element.textContent?.startsWith(`Paragraph ${index} `),
      );
    yield* Effect.promise(() =>
      expectElement.poll(() => paragraph(0), { timeout: 20_000 }).toBeDefined(),
    );
    // Only the pieces in or near view are drawn: a few hundred of the file's paragraphs.
    const paragraphs = () => container.querySelectorAll("p").length;
    expect(paragraphs()).toBeLessThan(PARAGRAPHS / 10);

    // Focus in the text, where a click on it leaves it.
    paragraph(0)?.closest<HTMLElement>("[data-virtual-list-viewport]")?.focus();
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
    const find = page.getByRole("searchbox", { name: "Find in file" });
    yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
    yield* Effect.promise(() => userEvent.keyboard("zanzibar"));
    const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
    // Every piece is counted, drawn or not.
    yield* Effect.promise(() =>
      expectElement.poll(() => status.element().textContent, { timeout: 20_000 }).toBe("1/2"),
    );
    yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
    yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("2/2"));

    // The far match's piece is drawn and scrolled to, with the match in view.
    const activeInView = () => {
      const [active] = CSS.highlights.get("t3-file-find-active")?.keys() ?? [];
      const scroller = paragraph(FAR)?.closest("[data-virtual-list-viewport]");
      if (!(active instanceof Range) || !scroller?.contains(active.startContainer)) return false;
      const box = scroller.getBoundingClientRect();
      const match = active.getBoundingClientRect();
      return active.toString() === "zanzibar" && match.top >= box.top && match.bottom <= box.bottom;
    };
    yield* Effect.promise(() => expectElement.poll(activeInView, { timeout: 20_000 }).toBe(true));
    expect(paragraphs()).toBeLessThan(PARAGRAPHS / 10);
    expect(paragraph(NEAR)).toBeUndefined();
  }).pipe(
    Effect.provide(Layer.merge(ThreadApiFixtures.layerMemory, DesktopShell.layerFor(undefined))),
  ),
);
