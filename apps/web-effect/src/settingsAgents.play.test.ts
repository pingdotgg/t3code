import { Component } from "effect/ui";
import { ProjectId, ProviderInstanceId, SecretProviderId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { LiveServerConfig } from "./queries/LiveServerConfig.ts";

import { AccessSettings } from "./components/settings/AccessSettings.ts";
import { BrowserSettings } from "./components/settings/BrowserSettings.ts";
import { ConnectionsSettings } from "./components/settings/ConnectionsSettings.ts";
import { DevicesSettings } from "./components/settings/DevicesSettings.ts";
import { SecretsSettings } from "./components/settings/SecretsSettings.ts";
import { SourceControlSettings } from "./components/settings/SourceControlSettings.ts";
import { ToolsSettings } from "./components/settings/ToolsSettings.ts";
import { ProvidersSettings } from "./components/settings/ProvidersSettings.ts";
import { TERMINAL_OPERATE_SCOPE } from "./components/settings/AgentsScopes.ts";
import { SettingsSectionProps } from "./components/settings/SettingsSectionProps.ts";
import { scopeProjectKey } from "./components/settings/CoreScopeSentence.ts";
import { I18n } from "./i18n/I18n.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as Toast from "./ui/Toast.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { EnvironmentId } from "@t3tools/contracts";

const props: SettingsSectionProps = { serverSummary: null, projects: [], environmentId: null };

type SectionName =
  | "access"
  | "browser"
  | "connections"
  | "devices"
  | "providers"
  | "secrets"
  | "sourceControl"
  | "tools";

/** Mounts one section under the I18n owner App provides, as the settings page does. */
const HostedSection = Html.component({
  name: "HostedSection",
  props: Schema.Struct({ section: Schema.String, ...SettingsSectionProps.fields }),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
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
          case "tools":
            return ToolsSettings(h, { props: sectionProps });
        }
      }
    },
  })
  .pipe(Component.provide(LiveServerConfig.layer));

const mount = (section: SectionName, sectionProps: SettingsSectionProps = props) =>
  HtmlPlay.make(HostedSection, { section, ...sectionProps });

const makeTestLayer = (agents = SettingsAgentsApiFixtures.makeMemory()) =>
  LayersFixtures.makeTestWith({}, agents);

/** A server that offers Linked environments, as the Environments page reads it. */
const linksOfferedConfig = ServerConfigFixtures.makeMemory(
  ServerConfigFixtures.serverConfig({
    environment: { capabilities: { peerLinks: true }, platform: { machine: "server" } },
  }),
);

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

it.effect("providers: Refresh also reloads the providers' secrets, as apps/web", () => {
  const refreshes: Array<unknown> = [];
  return Effect.gen(function* () {
    const play = yield* mount("providers");
    yield* play.expect(HtmlLocator.role("button", { name: "Select Codex" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^Refresh provider status/ }));
    yield* play.expect(HtmlLocator.role("button", { name: /^Refresh provider status/ })).toExist();
    assert.deepStrictEqual(refreshes, [{ instanceId: null, reloadSecrets: true }]);
  }).pipe(
    Effect.provide(
      makeTestLayer(
        SettingsAgentsApiFixtures.makeMemory({
          onRefreshProviders: (instanceId, options) =>
            refreshes.push({ instanceId, reloadSecrets: options?.reloadSecrets === true }),
        }),
      ),
    ),
  );
});

it.effect("providers: a pushed status check shows without a reload, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers", { ...props, environmentId: memoryEnvironmentId });
    // The fetched snapshot says Codex is signed in; the server's latest check says it is gone.
    yield* play.expect(Locator.text("Not found · Codex CLI went missing.")).toExist();
    yield* play.expect(Locator.text("Authenticated · ChatGPT Pro")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        Layer.merge(
          SettingsAgentsApiFixtures.makeMemory(),
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({
              providers: [
                {
                  instanceId: "codex",
                  driver: "codex",
                  enabled: true,
                  installed: false,
                  version: null,
                  status: "error",
                  auth: { status: "unknown" },
                  checkedAt: "2026-12-07T12:00:00.000Z",
                  message: "Codex CLI went missing.",
                  models: [],
                },
              ],
            }),
          ),
        ),
      ),
    ),
  ),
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

    // apps/web starts the new ChatGPT account's sign-in from its dialog after Continue; the
    // provider step offers it under the driver picker.
    yield* play.click(
      Locator.inside(
        Locator.attr("data-provider-list"),
        HtmlLocator.role("button", { name: "Add provider" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Sign in to Codex" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Connect a ChatGPT account instead" }));
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Continue")),
    );
    // The fixture reports every provider signed in, so the dialog closes as apps/web's does and the
    // new managed account opens with its ChatGPT account row.
    yield* play.expect(Locator.text("ChatGPT account")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Change account" })).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

const selected = (name: string) =>
  Locator.and(
    Locator.attr("aria-pressed", "true"),
    HtmlLocator.role("button", { name: `Select ${name}` }),
  );

it.effect("providers: a link naming an instance opens that instance, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers", {
      ...props,
      instanceId: ProviderInstanceId.make("claudeAgent"),
    });
    yield* play.expect(selected("Claude")).toExist();
    yield* play.expect(selected("Codex")).toBeAbsent();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("providers: an installable provider names the machine that runs it, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers", {
      ...props,
      instanceId: ProviderInstanceId.make("claudeAgent"),
    });
    yield* play.expect(Locator.text("Device that runs this provider.")).toExist();
    yield* play
      .expect(Locator.and(Locator.attr("dir", "rtl"), Locator.text("جهاز المختبر")))
      .toExist();
  }).pipe(
    Effect.provide(
      makeTestLayer(
        SettingsAgentsApiFixtures.makeMemory({
          environment: {
            ...SettingsAgentsApiFixtures.defaultAgentsMemoryEnvironment,
            environmentLabel: "جهاز المختبر",
            providers: [
              SettingsAgentsApiFixtures.memoryProvider(
                ProviderInstanceId.make("claudeAgent"),
                "claudeAgent",
                { enabled: false, installed: false, canInstall: true },
              ),
            ],
          },
        }),
      ),
    ),
  ),
);

it.effect("access: create a pairing link and revoke other clients", () =>
  Effect.gen(function* () {
    const play = yield* mount("access");
    yield* play.click(Locator.text("Authorized clients"));
    yield* play.expect(Locator.text("Living room iPad")).toExist();
    yield* play.expect(Locator.text("Tablet", { exact: false })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-panel"), Locator.text("Read only")),
    );
    yield* play.type(HtmlLocator.label("Client label (optional)"), "Phone");
    yield* play.click(
      Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Create link")),
    );
    // A loopback page has no link another device can open, and tests have no clipboard, so
    // the row offers the code to copy by hand, as apps/web does.
    yield* play.click(HtmlLocator.role("button", { name: "Show code" }));
    yield* play.expect(HtmlLocator.role("textbox")).toHaveValue("code-pairing-1");
    yield* play.click(HtmlLocator.role("button", { name: "Done" }));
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

it.effect("access: a broadcast hides client names and cannot revoke them, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* mount("access");
    yield* play.click(Locator.text("Authorized clients"));
    const revoke = HtmlLocator.role("button", { name: "Revoke Living room iPad" });
    yield* play.expect(revoke).toBeDisabled();
    yield* play
      .expect(
        Locator.inside(Locator.attr("data-broadcast-private"), Locator.text("Living room iPad")),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        Layer.merge(
          SettingsAgentsApiFixtures.makeMemory(),
          SettingsCoreApiFixtures.makeMemory({ client: { broadcastMode: true } }),
        ),
      ),
    ),
  ),
);

it.effect("tools: sign in to a server, and add one an agent uses", () =>
  Effect.gen(function* () {
    const play = yield* mount("tools");
    const dialogButton = (name: string) =>
      Locator.inside(
        Locator.attr("data-slot", "dialog-footer"),
        HtmlLocator.role("button", { name }),
      );

    yield* play.click(HtmlLocator.role("button", { name: "Sign in to tracker" }));
    yield* play.expect(Locator.text("Open sign-in page")).toExist();
    yield* play.type(
      HtmlLocator.label("Address of the page your browser opened"),
      "http://localhost:1455/callback?code=abc",
    );
    yield* play.click(dialogButton("Finish sign-in"));
    yield* play.expect(HtmlLocator.role("button", { name: "Sign out of tracker" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Add Linear to T3 Code" }));
    yield* play.expect(Locator.text("Add linear to T3 Code")).toExist();
    yield* play.click(dialogButton("Add server"));
    // A server added at an address starts its sign-in once the environment says it offers one.
    yield* play.expect(Locator.text("Sign in to linear")).toExist();
    yield* play.click(dialogButton("Cancel"));
    // The table groups servers by sign-in, and marks the agent's server as added.
    yield* play.expect(HtmlLocator.role("heading", { name: "Signed in" })).toExist();
    yield* play.expect(HtmlLocator.role("heading", { name: "Needs sign-in" })).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Add Linear to T3 Code" }))
      .toHaveCount(0);
    yield* play.expect(Locator.text("Added")).toExist();
    const api = yield* SettingsAgentsApi.SettingsAgentsApi;
    const { configs } = yield* api.mcpServerSettings;
    assert.deepStrictEqual(Object.keys(configs).toSorted(), ["linear", "tracker"]);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "tools: an agent's server T3 turned off, listed or not, turns back on, as apps/web (#54291)",
  () =>
    Effect.gen(function* () {
      const play = yield* mount("tools", { ...props, environmentId: memoryEnvironmentId });
      yield* play
        .expect(HtmlLocator.role("button", { name: "Turn Linear back on for agents in T3 Code" }))
        .toExist();
      yield* play
        .expect(
          HtmlLocator.role("button", { name: "Turn plugin-docs back on for agents in T3 Code" }),
        )
        .toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Add Linear to T3 Code" }))
        .toHaveCount(0);
      yield* play.click(
        HtmlLocator.role("button", { name: "Turn Linear back on for agents in T3 Code" }),
      );
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {},
          Layer.merge(
            SettingsAgentsApiFixtures.makeMemory(),
            ServerConfigFixtures.makeMemory(
              ServerConfigFixtures.serverConfig({
                settings: { disabledAgentMcpServers: ["Linear", "plugin-docs"] },
              }),
            ),
          ),
        ),
      ),
    ),
);

it.effect(
  "tools: a project's own MCP servers show for that project, with sign-in, as apps/web (#53674)",
  () => {
    const projectId = ProjectId.make("project-1");
    const project = {
      id: projectId,
      environmentId: memoryEnvironmentId,
      title: "codething",
      workspaceRoot: "/repo",
      defaultProvider: ProviderInstanceId.make("codex"),
      defaultModel: "gpt-5",
    };
    const docs = {
      enabled: true,
      transport: { type: "http" as const, url: "https://docs.example/mcp", headers: [] },
    };
    const sectionProps = { ...props, projects: [project], environmentId: memoryEnvironmentId };
    return Effect.gen(function* () {
      const play = yield* mount("tools", {
        ...sectionProps,
        projectScope: scopeProjectKey(project),
      });
      yield* play.expect(Locator.text("This project's servers")).toExist();
      yield* play.expect(Locator.text("Only agents working in this project get these.")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Sign in to docs" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove docs from T3 Code" }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Edit docs" })).toHaveCount(0);
      yield* play
        .expect(
          Locator.text(
            "These servers apply to the whole environment. Select All projects to change them.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Sign in to docs" }));
      yield* play.expect(Locator.text("Sign in to docs")).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {},
          Layer.merge(
            SettingsAgentsApiFixtures.makeMemory({
              projectMcpServers: { [projectId]: { docs } },
            }),
            ServerConfigFixtures.makeMemory(
              ServerConfigFixtures.serverConfig({
                settings: { projectSettingsOverrides: { [projectId]: { mcpServers: { docs } } } },
              }),
            ),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "tools: a project's remembered T3 Code tool approvals revoke one by one or all, as apps/web (#56425)",
  () => {
    const project = (id: string, title: string) => ({
      id: ProjectId.make(id),
      environmentId: memoryEnvironmentId,
      title,
      workspaceRoot: `/repo/${title}`,
      defaultProvider: ProviderInstanceId.make("codex"),
      defaultModel: "gpt-5",
    });
    const own = project("project-1", "codething");
    const other = project("project-2", "website");
    const approval = (projectId: string, tool: string) => ({
      projectId: ProjectId.make(projectId),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code" as const,
      tool,
    });
    const launch = approval("project-1", "t3_thread_launch");
    const revoked: Array<ReadonlyArray<unknown>> = [];
    return Effect.gen(function* () {
      const play = yield* mount("tools", {
        ...props,
        projects: [own, other],
        environmentId: memoryEnvironmentId,
        projectScope: scopeProjectKey(own),
      });
      // Only the selected project's answers are listed, folded under a count.
      yield* play.expect(Locator.text("1 always allowed")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /T3 Code tools/ }));
      yield* play.expect(Locator.text("t3_thread_list")).toBeAbsent();
      yield* play.click(
        HtmlLocator.role("button", {
          name: "Revoke approval for t3_thread_launch · codething · Codex",
        }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Reset all" }));
      assert.deepStrictEqual(revoked, [[launch], [launch]]);
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {},
          Layer.merge(
            SettingsAgentsApiFixtures.makeMemory({
              onRevokeToolApprovals: (approvals) => revoked.push(approvals),
            }),
            ServerConfigFixtures.makeMemory(
              ServerConfigFixtures.serverConfig({
                settings: {
                  codexMcpToolApprovals: [launch, approval("project-2", "t3_thread_list")],
                },
              }),
            ),
          ),
        ),
      ),
    );
  },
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
    yield* play.click(HtmlLocator.role("button", { name: "Remove provider" }));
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

it.effect("the environments map ignores modified arrow and space chords (#49418)", () =>
  Effect.gen(function* () {
    const play = yield* mount("connections");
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
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {},
        Layer.merge(SettingsAgentsApiFixtures.makeMemory(), linksOfferedConfig),
      ),
    ),
  ),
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
    // apps/web keeps Save off until the host is valid.
    yield* play.expect(saveHost).toHaveAttribute("disabled");
    yield* play.type(HtmlLocator.label("Name"), "Build Mac");
    yield* play.type(HtmlLocator.label("SSH target"), "me@unreachable-mac");
    yield* play.click(HtmlLocator.role("button", { name: "Test connection" }));
    yield* play.expect(Locator.text("1 of 1 failed")).toExist();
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
    yield* play
      .expect(Locator.text("Signed in as expo-dev with the access token saved here."))
      .toExist();
    yield* play.click(HtmlLocator.role("combobox", { name: "Expo project" }));
    yield* play.expect(HtmlLocator.role("option", { name: "@expo-dev/demo" })).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "access reveals a code to copy by hand; browser search engine needs a valid custom URL",
  () =>
    Effect.gen(function* () {
      const access = yield* mount("access");
      yield* access.click(HtmlLocator.role("button", { name: "Create link" }));
      yield* access.click(
        Locator.inside(Locator.attr("data-slot", "dialog-footer"), Locator.text("Create link")),
      );
      yield* access.click(HtmlLocator.role("button", { name: "Show code" }));
      yield* access.expect(Locator.text("Pairing code")).toExist();
      yield* access
        .expect(
          Locator.text(
            "Clipboard copy is unavailable here. Manually copy this code into another client.",
          ),
        )
        .toExist();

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
      yield* browser.keydown(HtmlLocator.label("Custom search URL"), "Enter");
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
    yield* play.type(HtmlLocator.label("Model ID"), "gpt-5");
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("group", { name: "Add custom model" }),
        HtmlLocator.role("button", { name: "Add" }),
      ),
    );
    // apps/web shows the refusal under the field and drops it once the slug changes.
    yield* play.expect(Locator.text("That model is already built in.")).toExist();
    // apps/web: screen readers hear the refusal and read it as the field's description.
    yield* play.expect(HtmlLocator.label("Model ID")).toHaveAttribute("aria-invalid", "true");
    yield* play
      .expect(HtmlLocator.label("Model ID"))
      .toHaveAttribute("aria-describedby", "custom-model-error-codex");
    yield* play
      .expect(
        Locator.and(HtmlLocator.role("alert"), Locator.attr("id", "custom-model-error-codex")),
      )
      .toExist();
    yield* play.type(HtmlLocator.label("Model ID"), "gpt-5-experimental");
    yield* play.expect(Locator.text("That model is already built in.")).toBeAbsent();
    yield* play.click(
      Locator.inside(
        HtmlLocator.role("group", { name: "Add custom model" }),
        HtmlLocator.role("button", { name: "Add" }),
      ),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Remove gpt-5-experimental" })).toExist();

    // apps/web's CustomModelEditor: rename, refuse an option without an id, then save.
    yield* play.click(HtmlLocator.role("button", { name: "Edit gpt-5-experimental" }));
    yield* play.type(
      Locator.attr("id", "custom-model-name-gpt-5-experimental"),
      "GPT Experimental",
    );
    yield* play.click(HtmlLocator.role("button", { name: "Custom option" }));
    yield* play.click(Locator.text("Save"));
    yield* play.expect(Locator.text("Option 1 needs an id.")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove option 1" }));
    yield* play.click(Locator.text("Save"));
    yield* play.expect(Locator.text("GPT Experimental")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove option 1" })).toHaveCount(0);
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
    // apps/web lists a source without an enable switch; Remove asks first.
    yield* play.expect(Locator.text("https://hub.example.com")).toExist();
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("providers: an HTTP usage source saves in browsers without URL.parse (#51636)", () =>
  Effect.gen(function* () {
    const play = yield* mount("providers");
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const parse = URL.parse;
        Reflect.deleteProperty(URL, "parse");
        return parse;
      }),
      (parse) => Effect.sync(() => Object.assign(URL, { parse })),
    );
    yield* play.click(HtmlLocator.role("button", { name: "Add HTTP source" }));
    yield* play.type(HtmlLocator.label("Endpoint URL"), "https://quota.example.com");
    yield* play
      .expect(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          HtmlLocator.role("button", { name: "Add source" }),
        ),
      )
      .toBeDisabled(false);
  }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
);

const savedEnvironment = (id: string, label: string) => ({
  environmentId: EnvironmentId.make(id),
  label,
  primary: false,
  phase: "connected",
  error: null,
  address: `https://${id}.example.com`,
});

it.effect("connections: pinning a saved environment lists it first under Pinned (#49354)", () =>
  Effect.gen(function* () {
    const connections = yield* mount("connections");
    yield* connections.click(HtmlLocator.role("button", { name: "List" }));
    yield* connections.expect(Locator.text("Pinned")).toHaveCount(0);
    yield* connections.click(HtmlLocator.role("button", { name: "Pin Zeta box" }));
    yield* connections.expect(Locator.text("Pinned")).toExist();
    yield* connections.expect(Locator.text("Other environments")).toExist();
    yield* connections.expect(HtmlLocator.role("button", { name: "Unpin Zeta box" })).toExist();
    const rows = connections.root
      .all(Locator.tag("h3"))
      .map(Locator.textOf)
      .filter((text) => text === "Alpha box" || text === "Zeta box");
    assert.deepStrictEqual(rows, ["Zeta box", "Alpha box"]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          environments: [
            LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
            savedEnvironment("alpha", "Alpha box"),
            savedEnvironment("zeta", "Zeta box"),
          ],
        },
        Layer.merge(SettingsAgentsApiFixtures.makeMemory(), linksOfferedConfig),
      ),
    ),
  ),
);
