import { DiscoveredLocalServer } from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const menuAt = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

const viteServer = Schema.decodeSync(DiscoveredLocalServer)({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173/",
  processName: "node",
  pid: 4242,
  terminal: null,
});

const surfacesApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
        ],
      },
      previews: { localServers: [viteServer] },
    },
  }),
  TestGlobalEvents.layer,
);

const openPanel = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.press("b", { ...mod(), alt: true });
  return play;
});
const add = Effect.fn("add")(function* (play: Effect.Success<typeof openPanel>, surface: RegExp) {
  yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
  yield* play.click(HtmlLocator.role("menuitem", { name: surface }));
});

it.effect(
  "a discovered dev server opens in a browser tab with its chrome; tabs rename, duplicate and close as a Shift-click selection",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* add(play, /^Browser/);
      yield* play.expect(Locator.text("Local servers")).toExist();
      yield* play.click(HtmlLocator.role("listitem", { name: "localhost:5173" }));
      const page = HtmlLocator.role("tab", { name: "http://localhost:5173/" });
      yield* play.expect(page).toExist();
      // The page's frames stream from a mount, which the test host does not run.
      yield* play.expect(Locator.text("Connecting...")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Preview menu" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Show device toolbar" }));
      yield* play.expect(HtmlLocator.role("toolbar", { name: "Browser device toolbar" })).toExist();

      // A tab's menu renames it, duplicates it, and closes a Shift-click selection.
      yield* add(play, /^Device/);
      yield* play.fire(HtmlLocator.role("tab", { name: "Device" }), "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Rename" }));
      yield* play.type(HtmlLocator.label("Device tab name"), "Pixel 9");
      yield* play.keydown(HtmlLocator.label("Device tab name"), "Enter");
      const pixel = HtmlLocator.role("tab", { name: "Pixel 9" });
      yield* play.expect(pixel).toExist();
      yield* play.fire(page, "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Duplicate" }));
      yield* play.expect(page).toHaveCount(2);
      // Shift-click selects from the copy in front through Pixel 9; the original stays.
      yield* play.fire(pixel, "pointerdown", { ...menuAt, button: 0, shift: true });
      yield* play.click(pixel);
      yield* play.fire(pixel, "contextmenu", menuAt);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Close selected tabs" }));
      yield* play.expect(page).toHaveCount(1);
      yield* play.expect(pixel).toBeAbsent();
    }).pipe(Effect.provide(surfacesApp)),
);
