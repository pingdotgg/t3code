import { Component } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { AttachmentPreview } from "./AttachmentPreview.ts";

const file = new Blob(
  ["# Notes\n\nThe **quarter**master signs.\n\nA second quartermaster waits.\n"],
  { type: "text/markdown" },
);

const Host = Html.component({
  name: "RenderedMarkdownFindHost",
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
                AttachmentPreview(h, {
                  props: {
                    attachment: {
                      attachmentId: "notes",
                      name: "notes.md",
                      mimeType: file.type,
                      sizeBytes: file.size,
                    },
                    theme: "light",
                    localUrl: h.props.url,
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live(
  "finds text in a rendered Markdown attachment while focus is on its header, as apps/web",
  () =>
    Effect.gen(function* () {
      const url = yield* Effect.acquireRelease(
        Effect.sync(() => URL.createObjectURL(file)),
        (url) => Effect.sync(() => URL.revokeObjectURL(url)),
      );
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, { url }, container));

      yield* Effect.promise(() =>
        expectElement.element(page.getByText("A second quartermaster waits.")).toBeVisible(),
      );
      // Where focus is after "Show rendered markdown": on the header, outside the rendered text.
      const toggle = page.getByRole("button", { name: "Show markdown source" }).element();
      if (toggle instanceof HTMLElement) toggle.focus();
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      const find = page.getByRole("searchbox", { name: "Find in file" });
      yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
      // The first match starts in bold text and ends outside it.
      yield* Effect.promise(() => userEvent.keyboard("quartermaster"));
      const status = page.getByRole("search", { name: "Find in file" }).getByRole("status");
      yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("1/2"));
      yield* Effect.promise(() => userEvent.keyboard("{Enter}"));
      yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("2/2"));
      // The match styles in index.css apply only under this marker.
      const marked = () => container.querySelector("[data-file-find-highlights]");
      expect(marked()?.textContent).toContain("A second quartermaster waits.");
      expect(CSS.highlights.get("t3-file-find")?.size).toBe(2);
      const active = [...(CSS.highlights.get("t3-file-find-active")?.keys() ?? [])];
      expect(active.map((range) => range.toString())).toEqual(["quartermaster"]);
      yield* Effect.promise(() => userEvent.keyboard("{Shift>}{Enter}{/Shift}"));
      yield* Effect.promise(() => expectElement.element(status).toHaveTextContent("1/2"));
      // Finding again from a step button must not make that button the return target.
      yield* Effect.promise(() =>
        userEvent.click(page.getByRole("button", { name: "Next match" }).element()),
      );
      yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}"));
      yield* Effect.promise(() => expectElement.element(find).toHaveFocus());
      yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
      yield* Effect.promise(() => expectElement.element(find).not.toBeInTheDocument());
      expect(marked()).toBeNull();
      expect(CSS.highlights.get("t3-file-find")?.size).toBe(0);
      // Closing gives focus back to where it was.
      yield* Effect.promise(() =>
        expectElement
          .element(page.getByRole("button", { name: "Show markdown source" }))
          .toHaveFocus(),
      );
    }).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);
