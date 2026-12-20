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
import * as EnvironmentServices from "./services/EnvironmentServices.ts";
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

it.effect(
  "devices: sources say why they are locked while a project is selected, as apps/web (#60418)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedSection, {
        section: "devices",
        ...props,
        projectScope: "github.com/acme/app",
      });
      yield* play
        .expect(Locator.text("Environment-wide setting. Select All projects to change it."))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Add source" })).toBeDisabled();
    }).pipe(Effect.provide(testLayer())),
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

const twoEnvironments = () =>
  LayersFixtures.makeTestWith(
    {
      environments: [
        LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
        environment("env-studio", "Studio", "connected"),
      ],
    },
    SettingsAgentsApiFixtures.makeMemory(),
  );

const hostsOn = (environmentId: EnvironmentId) =>
  EnvironmentServices.inEnvironment(environmentId)(
    Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) => api.deviceHosts),
  );

it.effect("devices: a host saved with several environments selected reaches each, as one row", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
    yield* play.type(HtmlLocator.label("Name"), "Mac mini");
    yield* play.type(HtmlLocator.label("SSH target"), "me@mac-mini");
    yield* play.click(saveHost);

    const local = yield* hostsOn(memoryEnvironmentId);
    const studio = yield* hostsOn(EnvironmentId.make("env-studio"));
    assert.deepStrictEqual(
      [local.ssh.map((host) => host.target), studio.ssh.map((host) => host.target)],
      [["me@mac-mini"], ["me@mac-mini"]],
    );
    yield* play.expect(Locator.text("me@mac-mini")).toHaveCount(1);
    yield* play
      .expect(Locator.text("Simulators and emulators installed on each environment's own machine."))
      .toExist();
  }).pipe(Effect.provide(twoEnvironments())),
);

it.effect("devices: a platform icon breaks down where it stands on each environment", () =>
  Effect.gen(function* () {
    for (const environmentId of [memoryEnvironmentId, EnvironmentId.make("env-studio")])
      yield* EnvironmentServices.inEnvironment(environmentId)(
        Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
          api.configureDevices({ enabled: true }),
        ),
      );
    const play = yield* mount("devices");
    const ios = HtmlLocator.role("button", { name: "Local simulators: iOS available" });
    yield* play.expect(ios).toExist();
    yield* play.click(ios);
    yield* play.expect(Locator.text("iOS available")).toExist();
    yield* play.expect(Locator.text("Local")).toExist();
    yield* play.expect(Locator.text("Studio")).toExist();
    yield* play.expect(Locator.text("Available", { exact: true })).toHaveCount(2);
  }).pipe(Effect.provide(twoEnvironments())),
);

it.effect("devices: a Simlock host has one agent token per selected environment", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Simlock pool (alpha)" }));
    yield* play.expect(Locator.text("Agent token · Local")).toExist();
    yield* play.expect(Locator.text("Agent token · Studio")).toExist();
    yield* play.type(HtmlLocator.label("Agent token · Studio"), "fake-token-123");
    yield* play.click(saveHost);

    const local = yield* hostsOn(memoryEnvironmentId);
    const studio = yield* hostsOn(EnvironmentId.make("env-studio"));
    assert.deepStrictEqual(
      [local.simlock.map((host) => host.agentToken), studio.simlock.map((host) => host.agentToken)],
      [[""], ["fake-token-123"]],
    );
  }).pipe(Effect.provide(twoEnvironments())),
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
