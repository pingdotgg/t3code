import { ProjectId, ProviderInstanceId, SecretProviderId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { ServerConfig as ServerConfigValue } from "@t3tools/contracts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { AccessSettings } from "./components/settings/AccessSettings.ts";
import { BrowserSettings } from "./components/settings/BrowserSettings.ts";
import { ConnectionsSettings } from "./components/settings/ConnectionsSettings.ts";
import { DevicesSettings } from "./components/settings/DevicesSettings.ts";
import { SecretsSettings } from "./components/settings/SecretsSettings.ts";
import { SourceControlSettings } from "./components/settings/SourceControlSettings.ts";
import { ProvidersSettings } from "./components/settings/ProvidersSettings.ts";
import { TERMINAL_OPERATE_SCOPE } from "./components/settings/AgentsScopes.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { I18n } from "./i18n/I18n.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as Toast from "./ui/Toast.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";

const props: SettingsSectionProps = { serverSummary: null, projects: [], environmentId: null };

type SectionName =
  | "access"
  | "browser"
  | "connections"
  | "devices"
  | "providers"
  | "secrets"
  | "sourceControl";

/** Mounts one section under the I18n owner App provides, as the settings page does. */
const HostedSection = Html.component({
  name: "HostedSection",
  props: Schema.Struct({ section: Schema.String, ...SettingsSectionProps.fields }),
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
        Toast.Provider(h, { children: [h.div.children(renderSection(section as SectionName))] }),
    });

    function renderSection(name: SectionName) {
      switch (name) {
        case "access":
          return AccessSettings(h, { props: sectionProps });
        case "browser":
          return BrowserSettings(h, { props: sectionProps });
        case "connections":
          return ConnectionsSettings(h, { props: sectionProps });
        case "devices":
          return DevicesSettings(h, { props: sectionProps });
        case "providers":
          return ProvidersSettings(h, { props: sectionProps });
        case "secrets":
          return SecretsSettings(h, { props: sectionProps });
        case "sourceControl":
          return SourceControlSettings(h, { props: sectionProps });
      }
    }
  },
});

const mount = (section: SectionName, sectionProps: SettingsSectionProps = props) =>
  HtmlPlay.make(HostedSection, { section, ...sectionProps });

const makeTestLayer = (agents = SettingsAgentsApiFixtures.makeMemory()) =>
  Layer.mergeAll(
    T3ServerFixtures.makeMemory(),
    Layer.provideMerge(agents, LayersFixtures.layerMemory),
  ).pipe(Layer.provideMerge(TestHost.layer()));

/** A server that offers Linked environments, as the Environments page reads it. */
const linksOfferedConfig = ServerConfigFixtures.makeMemory({
  environment: { capabilities: { peerLinks: true }, platform: { machine: "server" } },
  settings: { linkedEnvironmentsEnabled: true },
} as unknown as ServerConfigValue);

it.effect("browser access switch saves the server setting", () =>
  Effect.gen(function* () {
    const play = yield* mount("browser");
    const toggle = (checked: boolean) =>
      HtmlLocator.role("switch", { name: "Agent browser access", checked });
    yield* play.click(toggle(true));
    yield* play.expect(toggle(false)).toExist();
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;
    const environment = yield* api.environment;
    if (environment.enableAgentBrowserAccess) throw new Error("setting was not saved");
    yield* play.expect(Locator.text("Only available in the desktop app.")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("providers: toggle, update, add and remove an instance", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers");
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;

    yield* play.expect(HtmlLocator.role("button", { name: "Select Codex" })).toExist();
    yield* play.expect(Locator.text("Authenticated · ChatGPT Pro")).toExist();

    yield* play.click(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }));
    yield* play
      .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: false }))
      .toExist();
    const afterToggle = yield* api.environment;
    if (afterToggle.providerInstances[ProviderInstanceId.make("claudeAgent")]?.enabled !== false) {
      throw new Error("disabling Claude was not saved");
    }

    yield* play.click(HtmlLocator.role("button", { name: "Update now" }));
    yield* play.expect(Locator.text("v0.51.0")).toExist();

    yield* play.click(
      Locator.inside(
        Locator.attr("data-provider-list"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.click(Locator.text("Show more"));
    yield* play.expect(Locator.text("Or choose from ACP Registry")).toExist();
    yield* play.click(Locator.text("Show less"));
    yield* play.expect(Locator.text("Or choose from ACP Registry")).toBeAbsent();
    yield* play.click(Locator.text("Configure manually"));
    yield* play.type(HtmlLocator.label("Label"), "Work");
    yield* play.click(Locator.text("Next"));
    yield* play.click(Locator.text("Add instance"));
    yield* play.expect(HtmlLocator.role("button", { name: "Select Work" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Delete instance codex_work" }));
    yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Select Work" })).toHaveCount(0);

    // apps/web starts the new ChatGPT account's sign-in from its dialog after Continue.
    yield* play.click(
      Locator.inside(
        Locator.attr("data-provider-list"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.click(Locator.text("Continue with ChatGPT"));
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Continue")),
    );
    yield* play.expect(Locator.text("Complete sign-in in the terminal below.")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("access: create a pairing link and revoke other clients", () =>
  Effect.gen(function* () {
    const play = yield* mount("access");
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
    yield* play.expect(Locator.text("code-pairing-1")).toExist();
    yield* play.expect(Locator.text("Phone")).toExist();
    const access = yield* (yield* SettingsAgentsApi.SettingsAgentsApi).access;
    if (access.pairingLinks.at(-1)?.scopes.includes(TERMINAL_OPERATE_SCOPE)) {
      throw new Error("the Read only preset kept terminal access");
    }

    yield* play.click(HtmlLocator.role("button", { name: "Revoke others" }));
    yield* play.expect(Locator.text("Living room iPad")).toHaveCount(0);

    yield* play.click(HtmlLocator.role("button", { name: "Use in another app (MCP)" }));
    yield* play.expect(Locator.text("Use T3 Code in another app (MCP)")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("secrets: add, validate and remove a 1Password provider", () =>
  Effect.gen(function* () {
    const play = yield* mount("secrets");
    yield* play.expect(Locator.text("No secret providers configured.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Add provider" }));
    yield* play.type(HtmlLocator.label("Name"), "Work vault");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.expect(Locator.text("Enter the 1Password account.")).toExist();
    yield* play.type(HtmlLocator.label("Account"), "my.1password.com");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Toggle account visibility" }));
    yield* play.expect(Locator.text("my.1password.com")).toExist();
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;
    const saved = yield* api.environment;
    if (saved.secretProviders[0]?.id !== "work-vault") throw new Error("provider id not derived");

    yield* play.click(HtmlLocator.role("button", { name: "Remove Work vault" }));
    yield* play.click(HtmlLocator.role("button", { name: "Remove provider", hidden: true }));
    yield* play.expect(Locator.text("No secret providers configured.")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

// regression: #47240 a name with no Latin letter or digit could not be saved
it.effect("secrets: a provider named without Latin letters takes a generic id", () =>
  Effect.gen(function* () {
    const play = yield* mount("secrets");
    yield* play.click(HtmlLocator.role("button", { name: "Add provider" }));
    yield* play.type(HtmlLocator.label("Name"), "Рабочий");
    yield* play.type(HtmlLocator.label("Account"), "my.1password.com");
    yield* play.click(
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Remove Рабочий" })).toExist();
    const saved = yield* (yield* SettingsAgentsApi.SettingsAgentsApi).environment;
    assert.strictEqual(saved.secretProviders[0]?.id, "one-password");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("connections, source control and devices render and act", () =>
  Effect.gen(function* () {
    const connections = yield* mount("connections");
    yield* connections.click(HtmlLocator.role("button", { name: "This browser" }));
    yield* connections
      .expect(Locator.text("Each line from here is a saved route to an environment."))
      .toExist();
    yield* connections.click(HtmlLocator.role("button", { name: "List" }));
    yield* connections.click(HtmlLocator.role("button", { name: "Link an environment" }));
    yield* connections.type(HtmlLocator.label("Address"), "https://peer.example.com");
    yield* connections.type(HtmlLocator.label("Pairing code"), "abc");
    yield* connections.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Link")),
    );
    yield* connections.click(HtmlLocator.role("button", { name: "Forget peer.example.com" }));
    // The "Linked peer.example.com" toast outlives the row, so look for the row's own button.
    yield* connections
      .expect(HtmlLocator.role("button", { name: "Forget peer.example.com" }))
      .toHaveCount(0);

    const sourceControl = yield* mount("sourceControl");
    yield* sourceControl.click(
      HtmlLocator.role("button", { name: "Toggle source control account visibility" }),
    );
    yield* sourceControl.expect(Locator.text("octocat")).toExist();
    yield* sourceControl.click(
      HtmlLocator.role("switch", {
        name: "Offer GitHub when adding or publishing a project",
        checked: true,
      }),
    );
    yield* sourceControl
      .expect(
        HtmlLocator.role("switch", {
          name: "Offer GitHub when adding or publishing a project",
          checked: false,
        }),
      )
      .toExist();

    const devices = yield* mount("devices");
    yield* devices.click(HtmlLocator.role("switch", { name: "Device hub", checked: false }));
    yield* devices
      .expect(HtmlLocator.role("switch", { name: "Device hub", checked: true }))
      .toExist();
  }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(), linksOfferedConfig))),
);

it.effect("devices: add, test, edit and remove an SSH host; check an Expo account", () =>
  Effect.gen(function* () {
    const play = yield* mount("devices");
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;
    const saveHost = Locator.inside(
      Locator.attr("data-slot", "dialog-footer"),
      Locator.text("Save host"),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Machine over SSH" }));
    yield* play.click(saveHost);
    yield* play
      .expect(Locator.text("Give the host a name and an SSH target", { exact: false }))
      .toExist();
    yield* play.type(HtmlLocator.label("Name"), "Build Mac");
    yield* play.type(HtmlLocator.label("SSH target"), "me@unreachable-mac");
    yield* play.click(HtmlLocator.role("button", { name: "Test connection", hidden: true }));
    yield* play.expect(Locator.text("Can't connect: ssh: connect to host timed out")).toExist();
    yield* play.click(saveHost);
    yield* play.expect(Locator.text("me@unreachable-mac")).toExist();
    const saved = yield* api.deviceHosts;
    if (saved.ssh[0]?.id !== "build-mac") throw new Error("SSH host id not derived from its name");

    yield* play.click(HtmlLocator.role("button", { name: "Edit Build Mac" }));
    yield* play.type(HtmlLocator.label("Port"), "2222");
    yield* play.click(saveHost);
    const edited = yield* api.deviceHosts;
    if (edited.ssh[0]?.port !== 2222) throw new Error("SSH port not saved");

    yield* play.click(HtmlLocator.role("button", { name: "More" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Remove" }));
    yield* play.expect(Locator.text("Build Mac")).toHaveCount(0);

    yield* play.click(HtmlLocator.role("button", { name: "Add source" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Expo Simulators" }));
    yield* play.click(HtmlLocator.role("button", { name: "Check account", hidden: true }));
    yield* play
      .expect(Locator.text("Signed in as expo-dev with the access token saved here."))
      .toExist();
    yield* play.click(HtmlLocator.role("combobox", { name: "Expo project", hidden: true }));
    yield* play
      .expect(HtmlLocator.role("option", { name: "@expo-dev/demo", hidden: true }))
      .toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("access shows a QR code and copies; browser search engine needs a valid custom URL", () =>
  Effect.gen(function* () {
    const access = yield* mount("access");
    yield* access.click(HtmlLocator.role("button", { name: "Create link" }));
    yield* access.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Create link")),
    );
    yield* access
      .expect(HtmlLocator.role("img", { name: "Pairing link. Scan to open on another device" }))
      .toExist();
    yield* access.click(HtmlLocator.role("button", { name: "Copy code only" }));
    yield* access.expect(HtmlLocator.role("button", { name: "Copied" })).toExist();

    const browser = yield* mount("browser");
    yield* browser
      .expect(HtmlLocator.role("combobox", { name: "Search engine" }))
      .toHaveText("DuckDuckGo");
    yield* browser.click(HtmlLocator.role("combobox", { name: "Search engine" }));
    yield* browser.click(HtmlLocator.role("option", { name: "Custom" }));
    yield* browser
      .expect(Locator.text("Enter an http or https URL containing %s.", { exact: false }))
      .toExist();
    yield* browser.type(HtmlLocator.label("Custom search URL"), "https://example.com/?q=%s");
    yield* browser
      .expect(Locator.text("Enter an http or https URL containing %s.", { exact: false }))
      .toHaveCount(0);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("secrets: the remove confirm lists what reads from the provider", () =>
  Effect.gen(function* () {
    const play = yield* mount("secrets");
    yield* play.click(HtmlLocator.role("button", { name: "Remove Work vault" }));
    yield* play
      .expect(
        Locator.text(
          "These read from Work vault and will be unset. The secrets themselves are untouched.",
        ),
      )
      .toExist();
    yield* play.expect(Locator.text("Codex · OPENAI_API_KEY")).toExist();
  }).pipe(
    Effect.provide(
      makeTestLayer(
        SettingsAgentsApiFixtures.makeMemory({
          environment: {
            ...SettingsAgentsApiFixtures.defaultAgentsMemoryEnvironment,
            secretProviders: [
              {
                id: SecretProviderId.make("work-vault"),
                kind: "one_password",
                label: "Work vault",
                account: "my.1password.com",
                uses: [
                  { id: "provider:codex:env:OPENAI_API_KEY", label: "Codex · OPENAI_API_KEY" },
                ],
              },
            ],
          },
        }),
      ),
    ),
  ),
);

it.effect("source control: saves a host token, connects an issue tracker and binds a project", () =>
  Effect.gen(function* () {
    const play = yield* mount("sourceControl", {
      ...props,
      projects: [
        {
          id: ProjectId.make("project-1"),
          environmentId: memoryEnvironmentId,
          title: "codething",
          workspaceRoot: "/repo",
          defaultProvider: ProviderInstanceId.make("codex"),
          defaultModel: "gpt-5",
        },
      ],
    });
    yield* play.click(HtmlLocator.role("button", { name: "Toggle GitHub details" }));
    yield* play.type(HtmlLocator.label("Token"), "ghp_secret");
    yield* play.click(
      Locator.inside(
        HtmlLocator.label("GitHub token"),
        HtmlLocator.role("button", { name: "Save" }),
      ),
    );
    yield* play.expect(Locator.text("Saved for github.com.")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Toggle Linear details" }));
    yield* play.type(HtmlLocator.label("Personal API key"), "lin_api_key");
    yield* play.click(
      Locator.inside(
        Locator.attr("aria-label", "Linear settings"),
        HtmlLocator.role("button", { name: "Save" }),
      ),
    );
    yield* play
      .expect(
        Locator.text(
          "Connected as dev@example.com · no projects linked yet. Link one to a Linear team to list its issues.",
        ),
      )
      .toExist();
    yield* play.click(HtmlLocator.role("checkbox", { name: "Engineering (ENG)" }));
    yield* play.expect(Locator.text("Connected as dev@example.com · 1 project linked")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("providers: variables, custom models, terminal sign-in and usage sources", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers");
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;

    yield* play.click(HtmlLocator.role("button", { name: "Add variable" }));
    yield* play.type(HtmlLocator.label("Environment variable name 1"), "OPENAI_BASE_URL");
    yield* play.type(
      HtmlLocator.label("Environment variable value 1"),
      "https://proxy.example.com",
    );
    yield* play.click(HtmlLocator.role("button", { name: "Save variable" }));
    yield* play
      .expect(HtmlLocator.label("Environment variable name 1"))
      .toHaveValue("OPENAI_BASE_URL");
    const withVariable = yield* api.environment;
    if (
      withVariable.providerInstances[ProviderInstanceId.make("codex")]?.environment?.[0]?.name !==
      "OPENAI_BASE_URL"
    ) {
      throw new Error("variable was not saved");
    }

    yield* play.click(HtmlLocator.role("button", { name: "Add custom model" }));
    yield* play.type(HtmlLocator.label("Custom model slug"), "gpt-5");
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("group", { name: "Add custom model" }),
        HtmlLocator.role("button", { name: "Add" }),
      ),
    );
    yield* play.expect(Locator.text("That model is already built in.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
    yield* play.type(HtmlLocator.label("Custom model slug"), "gpt-5-experimental");
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("group", { name: "Add custom model" }),
        HtmlLocator.role("button", { name: "Add" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Remove gpt-5-experimental" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Add GPT-5 to favorites" }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Remove GPT-5 from favorites" }))
      .toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Select Claude" }));
    yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));
    yield* play.expect(Locator.text("Complete sign-in in the terminal below.")).toExist();
    yield* play.expect(HtmlLocator.label("Provider sign-in terminal")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Add hub" }));
    yield* play.type(HtmlLocator.label("Hub URL"), "https://hub.example.com");
    yield* play.type(HtmlLocator.label("Management key"), "secret");
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Add hub")),
    );
    yield* play
      .expect(HtmlLocator.role("switch", { name: "Enable https://hub.example.com" }))
      .toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);
