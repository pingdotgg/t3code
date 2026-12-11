import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { buildPairingAppLink } from "@t3tools/shared/remote";

import { AppNoDeps } from "./components/App.ts";
import * as DesktopHostFixtures from "./services/DesktopHost.test-fixtures.ts";
import { AppRoute } from "./routes.ts";
import * as DesktopShell from "./services/desktop/DesktopShell.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";

/** The bridge calls App's window shell makes, with the menu listener kept to drive it. */
const fakeBridge = () => {
  const menuListeners = new Set<(action: string) => void>();
  const linkListeners = new Set<(url: string) => void>();
  const unsubscribe = () => () => undefined;
  const bridge = DesktopHostFixtures.fakeDesktopBridge({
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
    webLinks: {
      onOpen: (listener: (url: string) => void) => {
        linkListeners.add(listener);
        return () => linkListeners.delete(listener);
      },
      setReady: () => Promise.resolve(),
    },
    appActivation: {
      onRequest: unsubscribe,
      setReady: () => Promise.resolve(),
      complete: () => Promise.resolve(),
    },
  });
  const menu = (action: string) =>
    Effect.sync(() => {
      for (const listener of menuListeners) listener(action);
    });
  const link = (url: string) =>
    Effect.sync(() => {
      for (const listener of linkListeners) listener(url);
    });
  return { bridge, menu, link };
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
    Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, DesktopShell.layerFor(fake.bridge))),
  );
});

it.effect("asks before adding the backend a desktop pairing link names, as apps/web", () => {
  const fake = fakeBridge();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("codething-mvp")).toExist();
    yield* fake.link(buildPairingAppLink("https://remote.example.com/pair#token=pairing-token"));
    const question = Locator.text("Add the backend at https://remote.example.com?");
    yield* play.expect(question).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(question).toBeAbsent();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, DesktopShell.layerFor(fake.bridge))),
  );
});

it.effect("opens a desktop webpage link in a new scratch thread's browser, as apps/web", () => {
  const fake = fakeBridge();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("codething-mvp")).toExist();
    yield* fake.link("https://example.com/docs");
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.match(router.location().url, /^\/draft\//);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.merge(
          DesktopShell.layerFor(fake.bridge),
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({ scratchWorkspaceRoot: "/workspace/.t3/scratch" }),
          ),
        ),
      ),
    ),
  );
});

it.effect("says why a desktop webpage link can't open with nowhere to start a thread", () => {
  const fake = fakeBridge();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("codething-mvp")).toExist();
    yield* fake.link("https://example.com/docs");
    yield* play.expect(Locator.text("Could not open the link")).toExist();
  }).pipe(
    Effect.provide(LayersFixtures.makeTestWith({ url: "/" }, DesktopShell.layerFor(fake.bridge))),
  );
});
