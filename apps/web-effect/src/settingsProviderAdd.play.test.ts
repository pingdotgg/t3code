import { Component } from "effect/ui";
import { ProviderInstanceId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ProvidersSettings } from "./components/settings/ProvidersSettings.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { I18n } from "./i18n/I18n.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as Toast from "./ui/Toast.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";
import { LiveServerConfig } from "./queries/LiveServerConfig.ts";

// apps/web's AddProviderInstanceDialog: the registry flow, per-driver drafts and step checks.

const HostedProviders = Html.component({
  name: "HostedProviders",
  props: SettingsSectionProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [h.div.children(ProvidersSettings(h, { props: h.props }))],
          }),
      }),
  })
  .pipe(Component.provide(LiveServerConfig.layer));

const mount = () =>
  HtmlPlay.make(HostedProviders, { serverSummary: null, projects: [], environmentId: null });

const testLayer = () => LayersFixtures.makeTestWith({}, SettingsAgentsApiFixtures.makeMemory());

const footerButton = (name: string) =>
  Locator.inside(Locator.attr("data-slot", "dialog-footer"), HtmlLocator.role("button", { name }));

const openWizard = Effect.gen(function* () {
  const play = yield* mount();
  yield* play.click(
    Locator.inside(
      Locator.attr("data-provider-list"),
      HtmlLocator.role("button", { name: "Add provider" }),
    ),
  );
  return play;
});

it.effect("only the steps scroll, so Cancel and Next stay in view (#49393)", () =>
  Effect.gen(function* () {
    const play = yield* openWizard;
    const scroller = Locator.className("overflow-y-auto");
    yield* play
      .expect(Locator.and(Locator.attr("data-slot", "dialog-panel"), scroller))
      .toHaveCount(1);
    yield* play.expect(footerButton("Cancel")).toExist();
    yield* play.expect(Locator.inside(scroller, footerButton("Cancel"))).toHaveCount(0);
    yield* play
      .expect(Locator.inside(scroller, HtmlLocator.role("heading", { name: "Add provider" })))
      .toHaveCount(0);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("a registry agent goes through Identity to its Sign in step", () =>
  Effect.gen(function* () {
    const play = yield* openWizard;
    yield* play.click(HtmlLocator.role("button", { name: "Show more" }));
    // The registry search waits out its debounce.
    yield* TestClock.adjust("300 millis");
    yield* play.click(HtmlLocator.role("button", { name: "Add Goose" }));

    yield* play.expect(HtmlLocator.role("textbox", { name: "Label" })).toHaveValue("Goose");
    yield* play.expect(HtmlLocator.role("button", { name: "Provider, step 1, Goose" })).toExist();
    yield* play.expect(Locator.text("Sign in")).toExist();
    // The prepared version and distribution, and the registry's source link.
    yield* play.expect(Locator.text("v1.0.0 · npx")).toExist();
    yield* play
      .expect(HtmlLocator.role("link", { name: "Open source for Goose (goose)" }))
      .toExist();
    yield* play.click(footerButton("Continue to sign-in"));

    // The memory server reports every instance signed in, so the step offers Done.
    yield* play.expect(footerButton("Done")).toExist();
    const saved = yield* (yield* SettingsAgentsApi.SettingsAgentsApi).environment;
    const instance = saved.providerInstances[ProviderInstanceId.make("acpRegistry_goose")];
    assert.deepStrictEqual(instance?.config, { agentId: "goose", distribution: "auto" });
  }).pipe(Effect.provide(testLayer())),
);

it.effect("the registry flow needs an agent before Identity", () =>
  Effect.gen(function* () {
    const play = yield* openWizard;
    yield* play.click(HtmlLocator.role("button", { name: "Show more" }));
    yield* play.click(HtmlLocator.role("button", { name: "Enter manually" }));
    yield* play.click(HtmlLocator.role("button", { name: "Search registry" }));
    yield* play.click(footerButton("Next"));
    yield* play.expect(Locator.text("Select an ACP or configure one manually.")).toExist();
    yield* play.expect(HtmlLocator.role("textbox", { name: "Label" })).toHaveCount(0);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("each driver keeps its own label while another is picked", () =>
  Effect.gen(function* () {
    const play = yield* openWizard;
    yield* play.click(HtmlLocator.role("radio", { name: "Claude" }));
    yield* play.click(footerButton("Next"));
    const label = HtmlLocator.role("textbox", { name: "Label" });
    yield* play.type(label, "Work");
    yield* play.click(footerButton("Back"));
    yield* play.click(HtmlLocator.role("radio", { name: "Codex" }));
    yield* play.click(HtmlLocator.role("radio", { name: "Claude" }));
    yield* play.click(footerButton("Next"));
    yield* play.expect(label).toHaveValue("Work");
  }).pipe(Effect.provide(testLayer())),
);

it.effect("a local ACP command saves its arguments and variables", () =>
  Effect.gen(function* () {
    const play = yield* openWizard;
    yield* play.click(HtmlLocator.role("button", { name: "Show more" }));
    yield* play.click(HtmlLocator.role("button", { name: "Local ACP command" }));
    yield* play.type(HtmlLocator.label("Executable"), "my-agent");
    yield* play.click(HtmlLocator.role("button", { name: "Add argument" }));
    yield* play.type(HtmlLocator.label("Argument 1"), "--acp");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-popup"),
        HtmlLocator.role("button", { name: "Add variable" }),
      ),
    );
    yield* play.type(HtmlLocator.label("Environment variable name 1"), "API_KEY");
    yield* play.type(HtmlLocator.label("Environment variable value 1"), "fake-token-123");
    yield* play.click(footerButton("Next"));
    yield* play.click(footerButton("Add instance"));

    const saved = yield* (yield* SettingsAgentsApi.SettingsAgentsApi).environment;
    const instance = Object.values(saved.providerInstances).find(
      (entry) => entry.driver === "acpRegistry",
    );
    assert.deepStrictEqual(instance?.config, {
      source: "local",
      commandPath: "my-agent",
      commandArgs: ["--acp"],
    });
    assert.deepStrictEqual(instance?.environment?.[0]?.name, "API_KEY");
  }).pipe(Effect.provide(testLayer())),
);
