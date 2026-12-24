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
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";
import { clientSession } from "../testkit/server/Access.ts";

const settingsApp = (url: string) => Layer.mergeAll(makePlayApp({ url }), TestGlobalEvents.layer);

it.effect(
  "agent browser access saves on the server, and a custom search engine needs a URL with %s",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const toggle = (checked: boolean) =>
        HtmlLocator.role("switch", { name: "Agent browser access", checked });
      yield* play.click(toggle(true));
      yield* play.expect(toggle(false)).toExist();
      assert.isFalse(host.serverConfig.settings.enableAgentBrowserAccess);

      const engine = HtmlLocator.role("combobox", { name: "Search engine" });
      const hint = Locator.text("Enter an http or https URL containing %s.", { exact: false });
      yield* play.expect(engine).toHaveText("DuckDuckGo");
      yield* play.click(engine);
      yield* play.click(HtmlLocator.role("option", { name: "Custom" }));
      yield* play.expect(hint).toExist();
      yield* play.type(HtmlLocator.label("Custom search URL"), "https://example.com/?q=%s");
      // The hint follows the saved URL, not the one being typed.
      yield* play.expect(hint).toExist();
      yield* play.keydown(HtmlLocator.label("Custom search URL"), "Enter");
      yield* play.expect(hint).toHaveCount(0);
    }).pipe(Effect.provide(settingsApp("/settings/browser"))),
);

it.effect(
  "access creates a read-only pairing link whose code shows to copy by hand, and revokes the other clients",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(Locator.text("Authorized clients"));
      yield* play.expect(Locator.text("Living room iPad")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "dialog-panel"), Locator.text("Read only")),
      );
      yield* play.type(HtmlLocator.label("Client label (optional)"), "Phone");
      yield* play.click(
        Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Create link")),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Show code" }));
      yield* play
        .expect(
          Locator.text(
            "Clipboard copy is unavailable here. Manually copy this code into another client.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      yield* play.expect(Locator.text("Phone")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Revoke others" }));
      yield* play.expect(Locator.text("Living room iPad")).toHaveCount(0);
      // Only the server's answer, how many it revoked, brings the toast.
      yield* play.expect(Locator.text("Revoked 1 other client")).toExist();
      const access = (yield* PlayServers).primary.access;
      assert.lengthOf(access.othersRevokes, 1);
      assert.deepStrictEqual(
        access.current().clientSessions.map((session) => session.client.label ?? null),
        [null],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/access",
            primary: {
              origin: "http://127.0.0.1:3773",
              access: { clients: [clientSession("ipad", "Living room iPad")] },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("while broadcasting, other clients' names are hidden and can't be revoked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(Locator.text("Authorized clients"));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Revoke Living room iPad" }))
      .toBeDisabled();
    yield* play
      .expect(
        Locator.inside(Locator.attr("data-broadcast-private"), Locator.text("Living room iPad")),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/settings/access",
          storage: { local: { "t3code:client-settings:v1": `{"broadcastMode":true}` } },
          primary: { access: { clients: [clientSession("ipad", "Living room iPad")] } },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
