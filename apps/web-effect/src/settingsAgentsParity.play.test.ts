import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { BrowserSettings } from "./components/settings/BrowserSettings.ts";
import { DevicesSettings } from "./components/settings/DevicesSettings.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { I18n } from "./i18n/I18n.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as Toast from "./ui/Toast.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const props: SettingsSectionProps = {
  serverSummary: {
    cwd: "/workspace",
    environmentId: memoryEnvironmentId,
    environmentLabel: "Build Mac",
    providers: [],
  },
  projects: [],
  environmentId: null,
};

const HostedSection = Html.component({
  name: "HostedParitySection",
  props: Schema.Struct({
    section: Schema.Literals(["browser", "devices"]),
    ...SettingsSectionProps.fields,
  }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { section, ...sectionProps } = h.props;
    return I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            h.div.children(
              section === "browser"
                ? BrowserSettings(h, { props: sectionProps })
                : DevicesSettings(h, { props: sectionProps }),
            ),
          ],
        }),
    });
  },
});

const mount = (section: "browser" | "devices") =>
  HtmlPlay.make(HostedSection, { section, ...props });

const testLayer = () => LayersFixtures.makeTestWith({}, SettingsAgentsApiFixtures.makeMemory());

const saveHost = Locator.inside(
  Locator.attr("data-slot", "dialog-footer"),
  HtmlLocator.role("button", { name: "Save host" }),
);

it.effect("devices: the SSH editor saves only a complete host and reports its check", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;

    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
    yield* play
      .expect(Locator.text("Connect from Local. Hosts on the same machine are skipped."))
      .toExist();
    yield* play.expect(saveHost).toHaveAttribute("disabled");
    yield* play.expect(Locator.text("Check access before saving")).toExist();

    yield* play.type(HtmlLocator.label("SSH target"), "me@unreachable-mac");
    yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
    yield* play.expect(Locator.text("1 of 1 failed")).toExist();
    yield* play.expect(Locator.text("Show error")).toExist();
    // A new target hasn't been checked yet.
    yield* play.type(HtmlLocator.label("SSH target"), "me@mac-mini");
    yield* play.expect(Locator.text("Check access before saving")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
    yield* play.expect(Locator.text("Connection checks passed")).toExist();
    yield* play.expect(Locator.text("iOS available")).toExist();
    yield* play.expect(Locator.text("Android unavailable")).toExist();

    yield* play.expect(saveHost).toHaveAttribute("disabled");
    yield* play.type(HtmlLocator.label("Name"), "Mac mini");
    yield* play.click(saveHost);
    const saved = yield* api.deviceHosts;
    assert.strictEqual(saved.ssh[0]?.target, "me@mac-mini");
  }).pipe(Effect.provide(testLayer())),
);

const environment = (id: string, label: string, phase: string) => ({
  environmentId: EnvironmentId.make(id),
  label,
  primary: false,
  phase,
  error: null,
  address: null,
});

it.effect("devices: an SSH host is tested from every selected environment", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
    yield* play
      .expect(
        Locator.text(
          "Connect from 2 selected environments. Hosts on the same machine are skipped.",
        ),
      )
      .toExist();
    yield* play.type(HtmlLocator.label("SSH target"), "me@localhost");
    yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
    // The offline environment fails at once; the open per-machine list names why.
    yield* play.expect(Locator.text("1 of 2 failed")).toExist();
    yield* play.expect(Locator.text("Already available locally")).toExist();
    yield* play.expect(Locator.text("Environment disconnected")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          environments: [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            environment("env-laptop", "Laptop", "offline"),
          ],
        },
        SettingsAgentsApiFixtures.makeMemory(),
      ),
    ),
  ),
);

it.effect("devices: the Expo editor checks the account as it opens", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Expo Simulators" }));
    yield* play
      .expect(Locator.text("Signed in as expo-dev with the access token saved here."))
      .toExist();
    yield* play.expect(Locator.text("No token saved.")).toHaveCount(0);
    yield* play.type(HtmlLocator.label("Expo access token"), "fake-token-123");
    yield* play.expect(Locator.text("Check the Expo account before choosing a project.")).toExist();
  }).pipe(Effect.provide(testLayer())),
);

it.effect("devices: a new Simlock host starts at the machine's gateway and checks its token", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Simlock pool (alpha)" }));
    yield* play
      .expect(HtmlLocator.label("Gateway URL"))
      .toHaveValue("https://gateway.example.ts.net:4700");
    yield* play.expect(Locator.text("Using this machine's agent-device token (agent).")).toExist();
    yield* play.type(HtmlLocator.label("Agent token"), "fake-token-123");
    yield* play.expect(Locator.text("Accepted as agent.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Clear agent token" })).toExist();
  }).pipe(Effect.provide(testLayer())),
);

it.effect("browser: the custom search URL hint follows the saved URL", () =>
  Effect.gen(function* () {
    const play = yield* mount("browser");
    yield* play.click(HtmlLocator.role("combobox", { name: "Search engine" }));
    yield* play.click(HtmlLocator.role("option", { name: "Custom" }));
    const hint = Locator.text("Enter an http or https URL containing %s.", { exact: false });
    yield* play.expect(hint).toExist();
    yield* play.type(HtmlLocator.label("Custom search URL"), "https://example.com/?q=%s");
    yield* play.expect(hint).toExist();
    yield* play.keydown(HtmlLocator.label("Custom search URL"), "Enter");
    yield* play.expect(hint).toHaveCount(0);
  }).pipe(Effect.provide(testLayer())),
);
