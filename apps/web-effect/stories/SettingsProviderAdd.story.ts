import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const providersApp = Layer.mergeAll(
  makePlayApp({ url: "/settings/providers" }),
  TestGlobalEvents.layer,
);
const footerButton = (name: string) =>
  Locator.inside(Locator.attr("data-slot", "dialog-footer"), HtmlLocator.role("button", { name }));
const addProvider = Locator.inside(
  HtmlLocator.role("region", { name: "Providers" }),
  HtmlLocator.role("button", { name: "Add provider" }),
);

it.effect(
  "the add-provider wizard keeps its footer out of the scroll (#49393), a driver's label across picks, and saves a local ACP command",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(addProvider);
      const wizard = HtmlLocator.role("dialog", { name: "Add provider" });
      const scroller = Locator.inside(wizard, Locator.className("overflow-y-auto"));
      yield* play.expect(footerButton("Cancel")).toExist();
      yield* play.expect(Locator.inside(scroller, footerButton("Cancel"))).toHaveCount(0);
      yield* play
        .expect(Locator.inside(scroller, HtmlLocator.role("heading", { name: "Add provider" })))
        .toHaveCount(0);

      yield* play.click(HtmlLocator.role("radio", { name: "Claude" }));
      yield* play.click(footerButton("Next"));
      const label = HtmlLocator.role("textbox", { name: "Label" });
      yield* play.type(label, "Work");
      yield* play.click(footerButton("Back"));
      yield* play.click(HtmlLocator.role("radio", { name: "Codex" }));
      yield* play.click(HtmlLocator.role("radio", { name: "Claude" }));
      yield* play.click(footerButton("Next"));
      yield* play.expect(label).toHaveValue("Work");
      yield* play.click(footerButton("Back"));

      yield* play.click(HtmlLocator.role("button", { name: "Show more" }));
      yield* play.click(HtmlLocator.role("button", { name: "Local ACP command" }));
      yield* play.type(HtmlLocator.label("Executable"), "my-agent");
      yield* play.click(HtmlLocator.role("button", { name: "Add argument" }));
      yield* play.type(HtmlLocator.label("Argument 1"), "--acp");
      yield* play.click(
        Locator.inside(wizard, HtmlLocator.role("button", { name: "Add variable" })),
      );
      yield* play.type(HtmlLocator.label("Environment variable name 1"), "API_KEY");
      yield* play.type(HtmlLocator.label("Environment variable value 1"), "fake-token-123");
      yield* play.click(footerButton("Next"));
      yield* play.click(footerButton("Add instance"));
      const instance = Object.values(host.serverConfig.settings.providerInstances).find(
        (entry) => entry.driver === "acpRegistry",
      );
      assert.deepStrictEqual(instance?.config, {
        source: "local",
        commandPath: "my-agent",
        commandArgs: ["--acp"],
      });
      assert.strictEqual(instance?.environment?.[0]?.name, "API_KEY");
    }).pipe(Effect.provide(providersApp)),
);

it.effect(
  "a registry agent goes through Identity to its Sign in step, and the flow needs one first",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(addProvider);
      yield* play.click(HtmlLocator.role("button", { name: "Show more" }));
      yield* play.click(HtmlLocator.role("button", { name: "Enter manually" }));
      yield* play.click(HtmlLocator.role("button", { name: "Search registry" }));
      yield* play.click(footerButton("Next"));
      yield* play
        .expect(Locator.text("Select an ACP or configure one manually.", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.role("textbox", { name: "Label" })).toHaveCount(0);

      // The registry search waits out its debounce.
      yield* TestClock.adjust("300 millis");
      yield* play.click(HtmlLocator.role("button", { name: "Add Goose" }));
      yield* play.expect(HtmlLocator.role("textbox", { name: "Label" })).toHaveValue("Goose");
      yield* play.expect(Locator.text("v1.0.0 · npx", { exact: false })).toExist();
      yield* play.click(footerButton("Continue to sign-in"));
      assert.deepStrictEqual(
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make("acpRegistry_goose")]
          ?.config,
        { agentId: "goose", distribution: "auto" },
      );
    }).pipe(Effect.provide(providersApp)),
);
