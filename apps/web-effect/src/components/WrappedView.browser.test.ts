import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect as expectElement } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { WRAPPED_HISTORY } from "../../testkit/fixtures/Wrapped.ts";
import { makeBrowserApp } from "../../testkit/PlayApp.ts";
import { AppNoDeps } from "./App.ts";
import { AppRoute } from "../routes.ts";

const SETUP = { timeout: 30_000 };

/** Whether a stylesheet holding `rule` is on the page. */
const installed = (rule: string) =>
  Array.from(document.head.querySelectorAll("style")).some((style) =>
    style.textContent?.includes(rule),
  );

// The start page and the story render on the same root element, which a shared style mount kept
// with the start page's stylesheet; only a real page installs one.
it.live("Start swaps the start page's stylesheet for the story's full-screen stage", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    const start = page.getByRole("button", { name: "Start", exact: true });
    yield* Effect.promise(() => expectElement.element(start, SETUP).toBeEnabled());
    assert.isTrue(installed("@keyframes wrMark"));
    yield* Effect.promise(() => start.click());
    const story = yield* Effect.promise(async () => {
      await expectElement
        .poll(() => container.querySelector<HTMLElement>("[data-wrapped=story]"), SETUP)
        .not.toBeNull();
      return container.querySelector<HTMLElement>("[data-wrapped=story]")!;
    });
    assert.strictEqual(getComputedStyle(story).position, "fixed");
    assert.isFalse(installed("@keyframes wrMark"));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeBrowserApp({ url: "/wrapped", primary: { wrapped: { history: WRAPPED_HISTORY } } }),
    ),
  ),
);
