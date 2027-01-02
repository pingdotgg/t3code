import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

const terminalApp = Layer.mergeAll(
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
    },
  }),
  TestGlobalEvents.layer,
);

// The test host runs no mounts: these cover the drawer's tabs and panes, not the terminal canvas.
it.effect("the terminal drawer opens, splits, switches and closes terminals", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Toggle terminal drawer" }));
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^New Terminal( \(.*\))?$/ }));
    yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toExist();
    const close = (name: string) =>
      HtmlLocator.role("button", { name: new RegExp(`^Close ${name}( \\(.*\\))?$`) });
    yield* play.click(close("Terminal 2"));
    yield* play.expect(Locator.text('Close terminal "Terminal 2"?', { exact: false })).toExist();
    yield* play.click(Locator.text("Confirm", { exact: false }));
    yield* play.expect(HtmlLocator.role("tab", { name: "Terminal 2" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();

    // A split shows both panes side by side; closing one leaves the other.
    const split = HtmlLocator.role("button", { name: /^Split Terminal Horizontally( \(.*\))?$/ });
    yield* play.click(split);
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 1 output" })).toExist();
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toExist();
    yield* play.click(close("Terminal 2"));
    yield* play.click(Locator.text("Confirm", { exact: false }));
    yield* play.expect(HtmlLocator.role("group", { name: "Terminal 2 output" })).toBeAbsent();
    yield* play.expect(split).toExist();
  }).pipe(Effect.provide(terminalApp)),
);

it.effect("toggling the terminal brings an open drawer out from behind a maximized panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const toggle = HtmlLocator.role("button", { name: "Toggle terminal drawer" });
    const output = HtmlLocator.role("group", { name: "Terminal 1 output" });
    yield* play.click(toggle);
    yield* play.expect(output).toExist();
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.click(HtmlLocator.role("button", { name: "Maximize panel" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Restore panel size" })).toExist();
    yield* play.click(toggle);
    yield* play.expect(HtmlLocator.role("button", { name: "Maximize panel" })).toExist();
    yield* play.expect(output).toExist();
  }).pipe(Effect.provide(terminalApp)),
);
