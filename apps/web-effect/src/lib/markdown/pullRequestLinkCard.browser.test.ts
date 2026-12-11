import { Component } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { ChatMarkdown } from "../wordsMarkdown.ts";

const TITLE = "feat(web-effect): port T3 Code web app to @effect/ui";

const Host = Html.component({
  name: "PullRequestLinkCardHost",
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
              h.p.children("Outside"),
              ChatMarkdown(h, {
                props: {
                  markdown:
                    "See [the port](https://github.com/pingdotgg/t3code/pull/142) and [Theo's note](https://github.com/pingdotgg/t3code/pull/142#issuecomment-1), [the docs](https://effect.website/docs) and [a lost one](https://github.com/pingdotgg/t3code/pull/999).",
                  theme: "dark",
                  className: "t3-words-markdown t3-chat-markdown",
                  findText: false,
                  environmentId: memoryEnvironmentId,
                  threadId: ThreadId.make("thread-1"),
                },
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

const cardText = () =>
  document.querySelector("[data-slot='preview-card-popup']")?.textContent ?? null;
const tooltipText = () =>
  document.querySelector("[data-slot='tooltip-popup']")?.textContent ?? null;

it.live("resting on a pull request link shows its card, as apps/web's PullRequestLinkPreview", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, {}, container));
      const link = () =>
        [...container.querySelectorAll("a")].find((a) => a.textContent === "the port") ?? null;
      yield* Effect.promise(() => expect.poll(link, { timeout: 20_000 }).not.toBeNull());

      yield* Effect.promise(() => userEvent.hover(link() ?? container));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 20_000 }).toContain(TITLE));
      expect(cardText()).toContain("pingdotgg/t3code#142");

      yield* Effect.promise(() => userEvent.hover(container.querySelector("p") ?? container));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 5_000 }).toBeNull());
    }),
  ).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);

it.live("other links, and a pull request link whose preview fails, show their URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, {}, container));
      const link = (text: string) =>
        [...container.querySelectorAll("a")].find((a) => a.textContent === text) ?? null;
      const outside = () => container.querySelector("p") ?? container;
      yield* Effect.promise(() =>
        expect.poll(() => link("the docs"), { timeout: 20_000 }).not.toBeNull(),
      );

      yield* Effect.promise(() => userEvent.hover(link("the docs") ?? container));
      yield* Effect.promise(() =>
        expect.poll(tooltipText, { timeout: 20_000 }).toBe("https://effect.website/docs"),
      );
      yield* Effect.promise(() => userEvent.hover(outside()));
      yield* Effect.promise(() => expect.poll(tooltipText, { timeout: 5_000 }).toBeNull());

      yield* Effect.promise(() => userEvent.hover(link("a lost one") ?? container));
      yield* Effect.promise(() =>
        expect
          .poll(tooltipText, { timeout: 20_000 })
          .toBe("https://github.com/pingdotgg/t3code/pull/999"),
      );
      expect(cardText()).toBeNull();
      yield* Effect.promise(() => userEvent.hover(outside()));
      yield* Effect.promise(() => expect.poll(tooltipText, { timeout: 5_000 }).toBeNull());
    }),
  ).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);
