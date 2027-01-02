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
      const label = HtmlLocator.role("textbox", { name: "Name" });
      yield* play.type(label, "Work");
      yield* play.click(footerButton("Back"));
      yield* play.click(HtmlLocator.role("radio", { name: "Codex" }));
      yield* play.click(HtmlLocator.role("radio", { name: "Claude" }));
      yield* play.click(footerButton("Next"));
      yield* play.expect(label).toHaveValue("Work");
      yield* play.click(footerButton("Back"));

      yield* play.click(HtmlLocator.role("button", { name: "Set up manually" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Run a local command" }));
      // apps/web suggests no name for a command, and keeps its variables under Advanced.
      yield* play.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("");
      yield* play.type(HtmlLocator.label("Executable"), "my-agent");
      yield* play.click(HtmlLocator.role("button", { name: "Add argument" }));
      yield* play.type(HtmlLocator.label("Argument 1"), "--acp");
      const addVariable = Locator.inside(
        wizard,
        HtmlLocator.role("button", { name: "Add variable" }),
      );
      yield* play.expect(addVariable).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.click(
        Locator.inside(wizard, HtmlLocator.role("button", { name: "Add variable" })),
      );
      yield* play.type(HtmlLocator.label("Environment variable name 1"), "API_KEY");
      yield* play.type(HtmlLocator.label("Environment variable value 1"), "fake-token-123");
      yield* play.click(footerButton("Add provider"));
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
  "More agents lists the registry under the providers; Choose opens an agent's Details and adding it opens its page, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(addProvider);
      yield* play.expect(HtmlLocator.role("heading", { name: "More agents" })).toExist();
      yield* play.expect(Locator.text("Loading agents…", { exact: false })).toExist();
      // The registry search waits out its debounce.
      yield* TestClock.adjust("300 millis");
      yield* play.click(HtmlLocator.role("button", { name: "Choose Goose" }));
      yield* play.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("Goose");
      yield* play.expect(Locator.text("v1.0.0 · npx", { exact: false })).toExist();
      yield* play.expect(Locator.text("Sign in", { exact: true })).toHaveCount(0);
      yield* play.click(footerButton("Add provider"));
      assert.deepStrictEqual(
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make("acpRegistry_goose")]
          ?.config,
        { agentId: "goose", distribution: "auto" },
      );
      yield* play.expect(HtmlLocator.role("dialog", { name: "Add provider" })).toBeAbsent();
      yield* play.expect(Locator.text("Goose added", { exact: false })).toExist();
    }).pipe(Effect.provide(providersApp)),
);

it.effect("a registry ID entered by hand is required before adding, as apps/web (#65586)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;
    yield* play.click(addProvider);
    yield* play.click(HtmlLocator.role("button", { name: "Set up manually" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Enter a registry ID" }));
    // apps/web asks for the ID, and keeps the command and sign-in method under Advanced.
    const advanced = (field: string) =>
      Locator.inside(Locator.attr("data-advanced", ""), HtmlLocator.label(field));
    yield* play.expect(HtmlLocator.label("Agent ID")).toExist();
    yield* play.expect(advanced("Agent ID")).toHaveCount(0);
    yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
    yield* play.expect(advanced("Command")).toExist();
    yield* play.expect(advanced("Sign-in method")).toExist();
    yield* play.type(HtmlLocator.role("textbox", { name: "Name" }), "Devin");
    yield* play.click(footerButton("Add provider"));
    yield* play
      .expect(Locator.text("Enter the agent's ID as the ACP Registry lists it", { exact: false }))
      .toExist();
    assert.isFalse(
      Object.values(host.serverConfig.settings.providerInstances).some(
        (entry) => entry.driver === "acpRegistry",
      ),
    );
  }).pipe(Effect.provide(providersApp)),
);

it.effect(
  "a registry search that fails offers Try again, which searches again, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(addProvider);
      yield* TestClock.adjust("300 millis");
      yield* play.expect(HtmlLocator.role("button", { name: "Choose Goose" })).toHaveCount(0);
      yield* play.click(HtmlLocator.role("button", { name: "Try again" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Choose Goose" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Try again" })).toHaveCount(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/settings/providers",
            primary: { acpRegistry: { failedSearches: 1 } },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "an invalid variable name under Advanced keeps the provider from being added and opens Advanced, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const before = Object.keys(host.serverConfig.settings.providerInstances);
      yield* play.click(addProvider);
      yield* play.click(HtmlLocator.role("button", { name: "Set up manually" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Run a local command" }));
      yield* play.type(HtmlLocator.role("textbox", { name: "Name" }), "Mine");
      yield* play.type(HtmlLocator.label("Executable"), "my-agent");
      const advanced = HtmlLocator.role("button", { name: "Advanced" });
      yield* play.click(advanced);
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("dialog", { name: "Add provider" }),
          HtmlLocator.role("button", { name: "Add variable" }),
        ),
      );
      yield* play.type(HtmlLocator.label("Environment variable name 1"), "1BAD");
      yield* play.click(advanced);
      yield* play.expect(advanced).toHaveAttribute("aria-expanded", "false");
      yield* play.click(footerButton("Add provider"));
      yield* play.expect(advanced).toHaveAttribute("aria-expanded", "true");
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.providerInstances), before);
    }).pipe(Effect.provide(providersApp)),
);

it.effect(
  "adding Codex uses the Codex CLI, and a ChatGPT account is the warned way back, as apps/web (#67562)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(addProvider);
      yield* play.click(HtmlLocator.role("radio", { name: "Codex" }));
      yield* play.click(footerButton("Next"));
      yield* play.expect(footerButton("Add provider")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Connect a ChatGPT account instead" }));
      yield* play.expect(Locator.text("Use Codex CLI instead")).toExist();
      yield* play.expect(footerButton("Continue")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Use the Codex CLI" }));
      yield* play.expect(Locator.text("Use Codex CLI instead")).toBeAbsent();
      yield* play.expect(footerButton("Add provider")).toExist();
    }).pipe(Effect.provide(providersApp)),
);
