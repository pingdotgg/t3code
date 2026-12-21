import type { DesktopBridge } from "@t3tools/contracts";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { makePlayApp, PlayServers, type PlayAppOptions } from "../testkit/PlayApp.ts";

/** The window shell App wires to the bridge, with its menu and link listeners kept to drive it. */
const desktopWindow = () => {
  const menuListeners = new Set<(action: string) => void>();
  const linkListeners = new Set<(url: string) => void>();
  const bridge: Partial<DesktopBridge> = {
    ...DESKTOP_WINDOW,
    onMenuAction: (listener) => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
    webLinks: {
      ...DESKTOP_WINDOW.webLinks,
      onOpen: (listener) => {
        linkListeners.add(listener);
        return () => linkListeners.delete(listener);
      },
    },
  };
  return {
    bridge,
    menu: (action: string) =>
      Effect.sync(() => {
        for (const listener of menuListeners) listener(action);
      }),
    link: (url: string) =>
      Effect.sync(() => {
        for (const listener of linkListeners) listener(url);
      }),
  };
};

const shellApp = (window: ReturnType<typeof desktopWindow>, options: PlayAppOptions = {}) =>
  Layer.mergeAll(makePlayApp({ ...options, desktop: window.bridge }), TestGlobalEvents.layer);

const menuWindow = desktopWindow();
it.effect(
  "the desktop app menu opens Settings and runs a shortcut a focused preview forwards",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("codething-mvp")).toExist();

      yield* menuWindow.menu("open-settings");
      yield* play.expect(Locator.text("Thread notifications")).toExist();
      assert.strictEqual(router.location().url, "/settings/general");

      // A forwarded keybinding command runs as if its keys reached this page.
      yield* menuWindow.menu("usage.open");
      yield* play.expect(HtmlLocator.role("button", { name: "Cost" })).toExist();
      assert.strictEqual(router.location().url, "/usage");
    }).pipe(Effect.provide(shellApp(menuWindow))),
);

const linkWindow = desktopWindow();
it.effect(
  "a desktop pairing link asks before adding its backend, and a webpage link with nowhere to start a thread says why, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("codething-mvp")).toExist();
      yield* linkWindow.link(
        buildPairingAppLink("https://remote.example.com/pair#token=pairing-token"),
      );
      const question = Locator.text("Add the backend at https://remote.example.com?");
      yield* play.expect(question).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.expect(question).toBeAbsent();

      yield* linkWindow.link("https://example.com/docs");
      yield* play.expect(Locator.text("Could not open the link")).toExist();
      // Cancelled, the backend was never added.
      yield* play.expect(Locator.text("Could not add backend")).toBeAbsent();
      yield* play.expect(Locator.text("remote.example.com")).toBeAbsent();
    }).pipe(Effect.provide(shellApp(linkWindow))),
);

const scratchWindow = desktopWindow();
it.effect("a desktop webpage link opens in a new scratch thread's browser, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("codething-mvp")).toExist();
    const server = (yield* PlayServers).primary;
    const before = router.location().url;
    yield* scratchWindow.link("https://example.com/docs");
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.match(router.location().url, /^\/draft\//);
    assert.notStrictEqual(router.location().url, before);
    assert.deepStrictEqual(
      server.previews.opens.map((open) => open.url),
      ["https://example.com/docs"],
    );
  }).pipe(
    Effect.provide(
      shellApp(scratchWindow, {
        primary: { serverConfig: { scratchWorkspaceRoot: "/workspace/.t3/scratch" } },
      }),
    ),
  ),
);
