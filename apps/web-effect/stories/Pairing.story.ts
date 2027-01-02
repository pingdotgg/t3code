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
import { makePlayApp, type PlayAppOptions } from "../testkit/PlayApp.ts";

const app = (options: PlayAppOptions) =>
  Layer.mergeAll(makePlayApp(options), TestGlobalEvents.layer);

it.effect("a hosted pairing link opens its own page in a paired browser, when followed", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
    yield* router.push(AppRoute.Pair({ search: { host: "https://box.example.com" } }));
    // The link is cut short of its token, so the page says so instead of opening the app.
    yield* play
      .expect(
        Locator.text("This pairing link is missing its backend host or token.", { exact: false }),
      )
      .toExist();
    assert.match(router.location().url, /^\/pair\?host=/);
  }).pipe(Effect.provide(app({}))),
);

it.effect(
  "a hosted pairing link opened in a paired browser stays on its page once threads load",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toBeAbsent();
      yield* play
        .expect(
          Locator.text("This pairing link is missing its backend host or token.", { exact: false }),
        )
        .toExist();
      assert.match(router.location().url, /^\/pair\?host=/);
    }).pipe(Effect.provide(app({ url: "/pair?host=https://box.example.com" }))),
);

it.effect("a browser that needs pairing pairs with a token after a rejected one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.type(HtmlLocator.label("Pairing token"), "wrong");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play
      .expect(
        Locator.text("Invalid pairing token. Check the token and try again.", { exact: false }),
      )
      .toExist();

    yield* play.type(HtmlLocator.label("Pairing token"), "test-token-123");
    yield* play.click(HtmlLocator.role("button", { name: "Continue" }));
    yield* play.expect(HtmlLocator.label("Pairing token")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
  }).pipe(
    Effect.provide(
      app({
        primary: {
          access: { pairingTokens: ["test-token-123"] },
          transport: (host) => host.setSessionOverride({ authenticated: false }),
        },
      }),
    ),
  ),
);

it.effect("agent sign-in arms its approval after a moment and follows the picked access", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));

    yield* play.expect(Locator.text("Connect Claude Code", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Approve Read only" })).toBeDisabled();
    yield* TestClock.adjust("1 second");
    yield* play.click(HtmlLocator.role("radio", { name: /Full access/ }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Approve Full access" }))
      .toBeDisabled(false);
  }).pipe(Effect.provide(app({ url: "/connect-agent" }))),
);
