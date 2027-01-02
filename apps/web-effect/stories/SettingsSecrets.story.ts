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

const settingsApp = (url: string) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: {
        serverConfig: { featureFlags: { secretProviders: true }, secretProviderSettings: true },
      },
    }),
    TestGlobalEvents.layer,
  );
const dialogAdd = Locator.inside(
  Locator.attr("data-slot", "dialog-footer"),
  HtmlLocator.role("button", { name: "Add provider" }),
);

it.effect(
  "a 1Password provider is added once its account is given, named from its title or generically, and removed [#47240]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play
        .expect(Locator.text("No secret providers configured.", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Add provider" }));
      yield* play.type(HtmlLocator.label("Name"), "Work vault");
      yield* play.click(dialogAdd);
      yield* play.expect(Locator.text("Enter the 1Password account.", { exact: false })).toExist();
      yield* play.type(HtmlLocator.label("Account"), "my.1password.com");
      yield* play.click(dialogAdd);
      yield* play.click(HtmlLocator.role("button", { name: "Toggle account visibility" }));
      yield* play.expect(Locator.text("my.1password.com", { exact: false })).toExist();
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.secretProviders), [
        "work-vault",
      ]);

      // A name with no Latin letter or digit takes a generic id.
      yield* play.click(HtmlLocator.role("button", { name: "Add provider" }));
      yield* play.type(HtmlLocator.label("Name"), "Рабочий");
      yield* play.type(HtmlLocator.label("Account"), "team.1password.com");
      yield* play.click(dialogAdd);
      yield* play.expect(HtmlLocator.role("button", { name: "Remove Рабочий" })).toExist();
      assert.include(Object.keys(host.serverConfig.settings.secretProviders), "one-password");

      yield* play.click(HtmlLocator.role("button", { name: "Remove Work vault" }));
      yield* play.click(HtmlLocator.role("button", { name: "Remove provider" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Remove Work vault" })).toBeAbsent();
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.secretProviders), [
        "one-password",
      ]);
    }).pipe(Effect.provide(settingsApp("/settings/secrets"))),
);
