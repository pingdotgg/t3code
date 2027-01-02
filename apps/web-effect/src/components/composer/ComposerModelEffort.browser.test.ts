import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { commands, page, userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const SETUP = { timeout: 30_000 };
const HELD = { timeout: 2_000 };

const focusedLabel = () => document.activeElement?.textContent?.trim() ?? null;

/** A key press on the focused row, with the layout's `key` and the key's position `code`. */
const press = (key: string, code: string) =>
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }),
  );

it.live(
  "the effort column moves with Up and Down and jumps to a typed level, on a non-Latin layout by its key, as apps/web (#63865)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      yield* Effect.promise(async () => {
        const trigger = page.getByRole("button", { name: /^GPT-5/ });
        await expect.element(trigger, SETUP).toBeVisible();
        await trigger.click();
        const medium = page.getByRole("radio", { name: /^Medium/ });
        await expect.element(medium, SETUP).toBeVisible();
        (medium.element() as HTMLElement).focus();
        expect(focusedLabel()).toMatch(/^Medium/);

        press("h", "KeyH");
        expect(focusedLabel()).toBe("High");
        press("ArrowUp", "ArrowUp");
        expect(focusedLabel()).toMatch(/^Medium/);
        // Russian: the key that types "л" sits where Latin layouts have L.
        press("л", "KeyL");
        expect(focusedLabel()).toBe("Low");
        press("р", "KeyH");
        expect(focusedLabel()).toBe("High");
        // Down at the last row stays there; a letter no level starts with moves nothing.
        press("ArrowDown", "ArrowDown");
        expect(focusedLabel()).toBe("High");
        press("x", "KeyX");
        expect(focusedLabel()).toBe("High");
      });
    }).pipe(
      Effect.provide(makeBrowserApp({ url: "/local/thread-1" }).pipe(Layer.merge(appHostLayer))),
    ),
);

it.live(
  "a mouse press opens the model picker before release with its search focused, and the release keeps it open, as apps/web (#68246)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
      yield* Effect.promise(async () => {
        const trigger = page.getByRole("button", { name: /^GPT-5/ });
        await expect.element(trigger, SETUP).toBeVisible();
        const search = page.getByPlaceholder("Search models...");
        await userEvent.hover(trigger);
        await commands.holdPointer();
        try {
          // Before release: without the press handler the picker waits for the click.
          await expect.element(search, HELD).toBeVisible();
          await expect.element(search, HELD).toHaveFocus();
        } finally {
          await commands.releasePointer();
        }
        // The release lands on the trigger, which keeps the picker open and the search focused.
        await expect.element(search).toHaveFocus();
        await trigger.click();
        await expect.element(search).not.toBeInTheDocument();
        // The keyboard still opens it.
        (trigger.element() as HTMLElement).focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(search).toHaveFocus();
      });
    }).pipe(
      Effect.provide(makeBrowserApp({ url: "/local/thread-1" }).pipe(Layer.merge(appHostLayer))),
    ),
);
