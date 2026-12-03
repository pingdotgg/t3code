import type { DesktopBridge } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import * as DesktopShell from "./services/desktop/DesktopShell.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

/** The bridge calls App's window shell makes, with the menu listener kept to drive it. */
const fakeBridge = () => {
  const menuListeners = new Set<(action: string) => void>();
  const unsubscribe = () => () => undefined;
  const bridge = {
    onMenuAction: (listener: (action: string) => void) => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
    setTheme: () => Promise.resolve(),
    onWindowFullscreenStateChange: unsubscribe,
    getWindowFullscreenState: () => false,
    onNotificationBadgeClear: unsubscribe,
    onQuitShortcut: unsubscribe,
    onTrackpadScrollBegin: unsubscribe,
    onTrackpadScrollEnd: unsubscribe,
    webLinks: { onOpen: unsubscribe, setReady: () => Promise.resolve() },
    appActivation: {
      onRequest: unsubscribe,
      setReady: () => Promise.resolve(),
      complete: () => Promise.resolve(),
    },
  };
  const menu = (action: string) =>
    Effect.sync(() => {
      for (const listener of menuListeners) listener(action);
    });
  return { bridge: bridge as unknown as DesktopBridge, menu };
};

it.effect("runs the desktop app menu and shortcuts a focused preview forwards", () => {
  const fake = fakeBridge();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("codething-mvp")).toExist();

    yield* fake.menu("open-settings");
    yield* play.expect(Locator.text("Thread notifications")).toExist();
    assert.strictEqual(router.location().url, "/settings/general");

    // A forwarded keybinding command runs as if its keys reached this page.
    yield* fake.menu("usage.open");
    yield* play.expect(HtmlLocator.role("button", { name: "Cost" })).toExist();
    assert.strictEqual(router.location().url, "/usage");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory())),
        DesktopShell.layerFor(fake.bridge),
        Router.memory({ routes: AppRoute, url: "/" }),
      ).pipe(Layer.provideMerge(TestHost.layer())),
    ),
  );
});
