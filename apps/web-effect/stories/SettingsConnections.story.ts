import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { CLIENT_VERSION } from "../src/components/settings/connections/ServerUpdate.ts";
import { DEFAULT_CAPABILITIES, makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const connectionsApp = Layer.mergeAll(
  makePlayApp({
    url: "/settings/connections",
    primary: { capabilities: { ...DEFAULT_CAPABILITIES, peerLinks: true } },
    saved: [
      { environmentId: EnvironmentId.make("alpha"), label: "Alpha box" },
      { environmentId: EnvironmentId.make("zeta"), label: "Zeta box" },
    ],
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "the environments map ignores modified arrow and space chords (#49418), and a pinned machine lists first (#49354)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const browser = HtmlLocator.role("button", { name: "This browser" });
      for (const modifier of [{ ctrl: true }, { alt: true }, { meta: true }]) {
        yield* play.keydown(browser, "ArrowRight", modifier);
        yield* play.expectIgnored();
        yield* play.keydown(browser, " ", modifier);
        yield* play.expectIgnored();
      }
      yield* play.expect(browser).toHaveAttribute("tabindex", "0");
      yield* play.keydown(browser, "ArrowRight");
      yield* play.expect(browser).toHaveAttribute("tabindex", "-1");

      yield* play.click(HtmlLocator.role("button", { name: "List" }));
      yield* play.expect(Locator.text("Pinned", { exact: false })).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Pin Zeta box" }));
      yield* play.expect(Locator.text("Pinned", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Unpin Zeta box" })).toExist();
      const rows = play.root
        .all(Locator.tag("h3"))
        .map(Locator.textOf)
        .filter((text) => text === "Alpha box" || text === "Zeta box");
      assert.deepStrictEqual(rows, ["Zeta box", "Alpha box"]);
    }).pipe(Effect.provide(connectionsApp)),
);

it.effect("a machine is linked by address and pairing code, then forgotten", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const connections = (yield* PlayServers).primary.connections;
    yield* play.click(HtmlLocator.role("button", { name: "List" }));
    yield* play.click(HtmlLocator.role("button", { name: "Link an environment" }));
    yield* play.type(HtmlLocator.label("Address"), "https://peer.example.com");
    yield* play.type(HtmlLocator.label("Pairing code"), "abc");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        Locator.text("Link", { exact: false }),
      ),
    );
    const forget = HtmlLocator.role("button", { name: "Forget peer.example.com" });
    yield* play.click(forget);
    yield* play.expect(forget).toHaveCount(0);
    assert.deepStrictEqual(
      connections.links.map(({ url, pairingCode }) => [url, pairingCode]),
      [["https://peer.example.com", "abc"]],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/connections",
          primary: { capabilities: { ...DEFAULT_CAPABILITIES, peerLinks: true } },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a release the server already refused is not offered as an update, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "List" }));
    yield* play.expect(Locator.text("Behind box", { exact: false })).toExist();
    const refused = HtmlLocator.role("button", { name: "Its launcher is too old" });
    yield* play.expect(refused).toExist();
    yield* play.expect(refused).toHaveAttribute("disabled", "");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Update for Behind box server" }))
      .toHaveCount(0);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/connections",
          saved: [
            {
              environmentId: EnvironmentId.make("behind"),
              label: "Behind box",
              transport: (host) => {
                host.serverConfig = {
                  ...host.serverConfig,
                  environment: {
                    ...host.serverConfig.environment,
                    serverVersion: "0.0.1",
                    capabilities: { ...DEFAULT_CAPABILITIES, serverSelfUpdate: "respawn" },
                  },
                  refusedUpdates: [
                    { targetVersion: CLIENT_VERSION, reason: "Its launcher is too old" },
                  ],
                };
              },
            },
          ],
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
