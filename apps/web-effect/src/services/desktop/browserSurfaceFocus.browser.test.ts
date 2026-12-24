import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { connectBrowserSurfaceFocus, makeBrowserSurfaceGuard } from "./browserSurfaceFocus.ts";

const button = (parent: HTMLElement, name: string) => {
  const element = document.createElement("button");
  element.textContent = name;
  parent.append(element);
  return element;
};

/** A toolbar and a footer around a slot, with the page drawn in the fixed host layer after them. */
const page = Effect.acquireRelease(
  Effect.sync(() => {
    const root = document.body.appendChild(document.createElement("div"));
    const toolbar = button(root, "Refresh");
    const slot = root.appendChild(document.createElement("div"));
    const footer = button(root, "Footer");
    const host = root.appendChild(document.createElement("div"));
    host.dataset.electronBrowserHost = "";
    const surface = host.appendChild(document.createElement("div"));
    surface.dataset.previewViewport = "tab-1";
    const start = makeBrowserSurfaceGuard(-1, () => slot);
    const end = makeBrowserSurfaceGuard(1, () => slot);
    const inside = document.createElement("button");
    surface.append(start, inside, end);
    for (const guard of [start, end]) guard.tabIndex = 0;
    const disconnect = connectBrowserSurfaceFocus(slot, surface);
    return { root, toolbar, footer, start, end, disconnect };
  }),
  ({ root, disconnect }) =>
    Effect.sync(() => {
      disconnect();
      root.remove();
    }),
);

const tab = (shiftKey = false) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true }));

it.effect(
  "Tab from the browser toolbar enters the page, and the page's end leads on to the footer, as apps/web (#64186)",
  () =>
    Effect.gen(function* () {
      const { toolbar, footer, start, end } = yield* page;
      toolbar.focus();
      tab();
      assert.strictEqual(document.activeElement, start);
      // Tabbing out of the page's last stop reaches its end guard, which hands focus to the footer.
      end.focus();
      assert.strictEqual(document.activeElement, footer);
      // Shift+Tab from the footer goes back into the page at its end.
      tab(true);
      assert.strictEqual(document.activeElement, end);
    }).pipe(Effect.scoped),
);
