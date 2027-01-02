import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { initialMemoryIssues } from "../testkit/fixtures/SourceControl.ts";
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
      yield* play.expect(Locator.text("codething-mvp", { exact: false })).toExist();

      yield* menuWindow.menu("open-settings");
      yield* play.expect(Locator.text("Thread notifications", { exact: false })).toExist();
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
      yield* play.expect(Locator.text("codething-mvp", { exact: false })).toExist();
      yield* linkWindow.link(
        buildPairingAppLink("https://remote.example.com/pair#token=pairing-token"),
      );
      const question = Locator.text("Add the backend at https://remote.example.com?", {
        exact: false,
      });
      yield* play.expect(question).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.expect(question).toBeAbsent();

      yield* linkWindow.link("https://example.com/docs");
      yield* play.expect(Locator.text("Could not open the link", { exact: false })).toExist();
      // Cancelled, the backend was never added.
      yield* play.expect(Locator.text("Could not add backend", { exact: false })).toBeAbsent();
      yield* play.expect(Locator.text("remote.example.com", { exact: false })).toBeAbsent();
    }).pipe(Effect.provide(shellApp(linkWindow))),
);

const scratchWindow = desktopWindow();
it.effect("a desktop webpage link opens in a new scratch thread's browser, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("codething-mvp", { exact: false })).toExist();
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

it.effect("live times hold still while the desktop window is hidden, as apps/web", () => {
  let setHidden: (hidden: boolean) => void = () => undefined;
  const bridge: Partial<DesktopBridge> = {
    ...desktopWindow().bridge,
    onWindowHiddenStateChange: (listener) => {
      setHidden = listener;
      return () => undefined;
    },
  };
  const issue = HtmlLocator.role("button", { name: /^#98 / });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(issue).toHaveText(/just now$/);
    yield* TestClock.adjust("2 minutes");
    yield* play.expect(issue).toHaveText(/2m ago$/);
    setHidden(true);
    yield* TestClock.adjust("5 minutes");
    yield* play.expect(issue).toHaveText(/2m ago$/);
    // A return to view shows the time at once.
    setHidden(false);
    yield* play.expect(issue).toHaveText(/7m ago$/);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/issues",
          desktop: bridge,
          primary: {
            // Updated as the Play starts.
            issues: {
              hosted: initialMemoryIssues().map(({ detail }) => ({
                detail: { ...detail, updatedAt: "2026-01-01T00:00:00.000Z" },
              })),
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  );
});
