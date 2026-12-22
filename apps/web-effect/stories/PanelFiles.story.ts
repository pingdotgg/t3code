import { isMacPlatform } from "@t3tools/shared/keybindings";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

const FILES = {
  "README.md": "# codething-mvp\n\nA minimal GUI for coding agents.\n",
  "src/math.ts":
    "export function clamp(value: number, min: number, max: number) {\n  return Math.min(Math.max(value, min), max);\n}\n",
  "apps/web-effect/src/components/UsageView.ts": "export const UsageView = null;\n",
  "assets/logo.png": "\u0089PNG",
};

const panelApp = Layer.mergeAll(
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
      workspace: {
        files: FILES,
        searches: { usage: ["apps/web-effect/src/components/UsageView.ts"] },
      },
    },
  }),
  TestGlobalEvents.layer,
);

const openPanel = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.press("b", { ...mod(), alt: true });
  return play;
});

it.effect(
  "the panel's Files tree opens file tabs beside it, and its search finds deeper files",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      yield* play.expect(HtmlLocator.role("treeitem", { name: "README.md" })).toExist();
      yield* play.click(HtmlLocator.role("treeitem", { name: "src" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "math.ts" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toExist();
      yield* play.expect(Locator.text("export function clamp", { exact: false })).toExist();
      // The file tab takes the Files tab's place, with the tree beside it as apps/web's explorer.
      yield* play.expect(HtmlLocator.role("tab", { name: "Files" })).toBeAbsent();

      yield* play.type(HtmlLocator.label("Search codething-mvp files"), "usage");
      // The search waits for typing to pause before it asks the server.
      yield* TestClock.adjust("200 millis");
      yield* play.expect(HtmlLocator.role("treeitem", { name: "UsageView.ts" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close math.ts" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /math\.ts/ })).toBeAbsent();
    }).pipe(Effect.provide(panelApp)),
);

it.effect(
  "the + button names its shortcut (#53210) and its menu opens a surface by letter; Markdown opens as source and images preview",
  () =>
    Effect.gen(function* () {
      const play = yield* openPanel;
      yield* play.click(HtmlLocator.role("button", { name: /^Files/ }));
      const add = HtmlLocator.role("button", { name: "Add panel surface" });
      yield* play.fire(add, "focus", { focusVisible: true });
      yield* play
        .expect(Locator.attr("data-slot", "tooltip-popup"))
        .toHaveText(/^Add panel surface \((⌘|Ctrl\+)T\)$/);

      // The "+" menu opens a surface with the letter it shows, as apps/web's.
      yield* play.click(add);
      yield* play.press("d");
      yield* play.expect(HtmlLocator.role("tab", { name: "Diff" })).toExist();
      yield* play.click(HtmlLocator.role("tab", { name: "Files" }));

      // As apps/web, Markdown opens as source until the rendered view is picked.
      yield* play.click(HtmlLocator.role("treeitem", { name: "README.md" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Show rendered markdown" })).toExist();
      yield* play.expect(HtmlLocator.label("File contents")).toExist();
      yield* play.click(HtmlLocator.role("treeitem", { name: "assets" }));
      yield* play.click(HtmlLocator.role("treeitem", { name: "logo.png" }));
      yield* play.expect(HtmlLocator.role("img", { name: "assets/logo.png" })).toExist();
    }).pipe(Effect.provide(panelApp)),
);
