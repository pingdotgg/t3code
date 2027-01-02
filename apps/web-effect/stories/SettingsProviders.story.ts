import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { scopeProjectKey } from "../src/components/settings/CoreScopeSentence.ts";
import type { ProjectItem } from "../src/model.ts";
import { codex, CODEX_ENCODED, provider } from "../testkit/fixtures/ServerData.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const claude = provider({
  instanceId: "claudeAgent",
  displayName: "Claude",
  models: [{ slug: "claude-haiku", name: "Claude Haiku", isCustom: false, capabilities: null }],
});

/** A provider in the list beside the open one: its name starts the row's label. */
const providerRow = (name: string) =>
  Locator.inside(
    HtmlLocator.role("navigation", { name: "Providers" }),
    HtmlLocator.role("button", { name: new RegExp(`^${name}`) }),
  );

const usageDialogButton = (name: string) =>
  Locator.inside(Locator.attr("data-slot", "dialog-footer"), HtmlLocator.role("button", { name }));

/** apps/web's "Add source" menu, and the kind of source it adds. */
const addSourceMenu = Locator.inside(
  HtmlLocator.role("region", { name: "Usage sources" }),
  HtmlLocator.role("button", { name: "Add source" }),
);
const usageKind = (kind: "CLIProxyAPI hub" | "HTTP quota source") =>
  HtmlLocator.role("menuitem", { name: new RegExp(`^${kind}`) });

const providersApp = (url: string, primary: Omit<PlayHost, "environmentId"> = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      primary: { serverConfig: { providers: [codex, claude] }, ...primary },
    }),
    TestGlobalEvents.layer,
  );

it.effect(
  "a provider turns off, Refresh reloads secrets too, and a new instance is added in two steps and removed, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settings = (yield* PlayServers).primary.settings;
      yield* play.expect(providerRow("Codex")).toExist();
      yield* play.click(providerRow("Claude"));
      yield* play.click(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: false }))
        .toExist();

      yield* play.click(HtmlLocator.role("button", { name: /^Refresh provider status/ }));
      yield* play
        .expect(HtmlLocator.role("button", { name: /^Refresh provider status/ }))
        .toExist();
      assert.isTrue(settings.providerRefreshes.at(-1)?.reloadSecrets);

      yield* play.click(HtmlLocator.role("button", { name: "Add provider" }));
      yield* play.expect(HtmlLocator.role("heading", { name: "More agents" })).toExist();
      // apps/web's two steps: Codex, then its Details, which ask how it runs.
      yield* play.click(Locator.text("Next", { exact: false }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Connect a ChatGPT account instead" }))
        .toExist();
      yield* play.expect(HtmlLocator.role("textbox", { name: "Instance ID" })).toHaveCount(0);
      yield* play.type(HtmlLocator.role("textbox", { name: "Name" }), "Work");
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play
        .expect(HtmlLocator.role("textbox", { name: "Instance ID" }))
        .toHaveValue("codex_work");
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          HtmlLocator.role("button", { name: "Add provider" }),
        ),
      );
      yield* play.expect(Locator.text("Work added")).toExist();
      yield* play.expect(providerRow("Work")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "More actions for Work" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Remove provider" }));
      yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
      yield* play.expect(providerRow("Work")).toHaveCount(0);
      yield* play.expect(Locator.text("Removed Work")).toExist();
    }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "a provider's row names its plan and version, and opens its detail on its account, launch settings and appearance, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const detail = (locator: Locator.Locator) =>
        Locator.inside(Locator.attr("data-provider-detail"), locator);
      // Next to a green dot the plan alone says it is signed in, without its last word.
      yield* play.expect(providerRow("Codex.*v1\\.0\\.0.*Signed in · ChatGPT Pro 200")).toExist();
      yield* play
        .expect(Locator.inside(providerRow("Codex"), Locator.text("ChatGPT Pro 200")))
        .toExist();
      yield* play.click(providerRow("Claude"));
      yield* play
        .expect(Locator.and(Locator.attr("aria-current", "true"), providerRow("Claude")))
        .toExist();
      yield* play.expect(detail(HtmlLocator.role("heading", { name: "Claude" }))).toExist();
      yield* play.expect(detail(Locator.text("Signed in", { exact: false }))).toExist();
      yield* play.expect(detail(HtmlLocator.role("region", { name: "Launch settings" }))).toExist();
      yield* play
        .expect(detail(Locator.text("Shown in the model picker and in threads.")))
        .toExist();
      // A built-in provider with nothing saved has nothing to remove.
      yield* play
        .expect(HtmlLocator.role("button", { name: "More actions for Claude" }))
        .toHaveCount(0);
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [
              provider({
                ...CODEX_ENCODED,
                auth: {
                  status: "authenticated",
                  type: "chatgpt",
                  label: "ChatGPT Pro 200 Subscription",
                },
              }),
              claude,
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "renaming a provider says Saving… while the write is out, then Saved for two seconds, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settings = (yield* PlayServers).primary.settings;
      const appearance = HtmlLocator.role("region", { name: "Appearance" });
      const mark = (text: string) => Locator.inside(appearance, Locator.text(text));
      const status = Locator.inside(appearance, HtmlLocator.role("status"));
      yield* play.expect(providerRow("Codex")).toExist();
      settings.holdWrites();
      yield* play.change(Locator.inside(appearance, HtmlLocator.label("Display name")), "Work");
      yield* play.expect(mark("Saving…")).toExist();
      yield* play.expect(status).toHaveText("");
      yield* settings.releaseWrite;
      yield* play.expect(status).toHaveText("Saved");
      yield* play.expect(providerRow("Work")).toExist();
      yield* TestClock.adjust("2 seconds");
      yield* play.expect(status).toHaveText("");
      yield* play.expect(mark("Saving…")).toHaveCount(0);
    }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "a provider page shows the server's latest status check, and a link opens an installable instance naming its machine",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(providerRow("Codex.*Not installed")).toExist();
      yield* play
        .expect(Locator.and(Locator.attr("aria-current", "true"), providerRow("Claude")))
        .toExist();
      // Not installed, it names the machine that would run it, in that name's direction.
      yield* play
        .expect(Locator.text("Device that runs this provider.", { exact: false }))
        .toExist();
      yield* play
        .expect(Locator.and(Locator.attr("dir", "rtl"), Locator.text("جهاز المختبر")))
        .toHaveCount(3);
    }).pipe(
      Effect.provide(
        providersApp(
          `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=claudeAgent`,
          {
            label: "جهاز المختبر",
            serverConfig: {
              providers: [
                provider({
                  ...CODEX_ENCODED,
                  installed: false,
                  version: null,
                  status: "error",
                  auth: { status: "unknown" },
                  message: "Codex CLI went missing.",
                  models: [],
                }),
                provider({
                  instanceId: "claudeAgent",
                  displayName: "Claude",
                  installed: false,
                  setup: { canAuthenticate: false, canInstall: true },
                }),
              ],
            },
          },
        ),
      ),
    ),
);

it.effect(
  "a provider saves a variable and a custom model, refusing a built-in or an option without an id, and favorites a model",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const instance = () =>
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make("codex")];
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
      assert.strictEqual(instance()?.environment?.[0]?.name, "OPENAI_BASE_URL");

      const add = Locator.inside(
        HtmlLocator.role("group", { name: "Add custom model" }),
        HtmlLocator.role("button", { name: "Add" }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Add custom model" }));
      yield* play.type(HtmlLocator.label("Model ID"), "gpt-5");
      yield* play.click(add);
      yield* play
        .expect(Locator.text("That model is already built in.", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.label("Model ID")).toHaveAttribute("aria-invalid", "true");
      yield* play.type(HtmlLocator.label("Model ID"), "gpt-5-experimental");
      yield* play
        .expect(Locator.text("That model is already built in.", { exact: false }))
        .toBeAbsent();
      yield* play.click(add);
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove gpt-5-experimental" }))
        .toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Edit gpt-5-experimental" }));
      yield* play.type(
        Locator.attr("id", "custom-model-name-gpt-5-experimental"),
        "GPT Experimental",
      );
      yield* play.click(HtmlLocator.role("button", { name: "Custom option" }));
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(Locator.text("Option 1 needs an id.", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove option 1" }));
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(Locator.text("GPT Experimental", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Add GPT-5 to favorites" }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Remove GPT-5 from favorites" }))
        .toExist();
    }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "a provider updates, signs in through a terminal, adds a usage hub and an HTTP source (#51636)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Update now" }));
      yield* play.expect(Locator.text("v0.51.0", { exact: false })).toExist();

      yield* play.click(providerRow("Claude"));
      yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));
      yield* play
        .expect(Locator.text("Complete sign-in in the terminal below.", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.label("Provider sign-in terminal")).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.providerAuth.starts.map(({ instanceId }) => instanceId),
        ["claudeAgent"],
      );

      yield* play.click(addSourceMenu);
      yield* play.click(usageKind("CLIProxyAPI hub"));
      yield* play.type(HtmlLocator.label("Hub URL"), "https://hub.example.com");
      yield* play.type(HtmlLocator.label("Management key"), "secret");
      yield* play.click(usageDialogButton("Add source"));
      yield* play.expect(Locator.text("https://hub.example.com", { exact: false })).toExist();

      // Browsers without URL.parse still take the address.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const parse = URL.parse;
          Reflect.deleteProperty(URL, "parse");
          return parse;
        }),
        (parse) => Effect.sync(() => Object.assign(URL, { parse })),
      );
      yield* play.click(addSourceMenu);
      yield* play.click(usageKind("HTTP quota source"));
      yield* play.type(HtmlLocator.label("Endpoint URL"), "https://quota.example.com");
      yield* play.click(usageDialogButton("Add source"));
      yield* play
        .expect(HtmlLocator.role("heading", { name: "quota.example.com", level: 3 }))
        .toExist();
    }).pipe(
      Effect.scoped,
      Effect.provide(
        providersApp("/settings/providers", {
          providerAuth: {
            interactions: {
              claudeAgent: {
                type: "terminal",
                id: "claude-login",
                output: "Opening the sign-in page…",
              },
            },
          },
          serverConfig: {
            providers: [
              provider({
                ...CODEX_ENCODED,
                version: "0.50.0",
                versionAdvisory: {
                  status: "behind_latest",
                  currentVersion: "0.50.0",
                  latestVersion: "0.51.0",
                  updateCommand: "npm install -g @openai/codex@0.51.0",
                  canUpdate: true,
                  checkedAt: null,
                  message: null,
                },
              }),
              provider({
                instanceId: "claudeAgent",
                displayName: "Claude",
                auth: { status: "unauthenticated" },
                setup: { canAuthenticate: true, canInstall: false },
              }),
            ],
            // Copilot starts off until someone turns it on.
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [ProviderInstanceId.make("githubCopilot")]: {
                  driver: ProviderDriverKind.make("githubCopilot"),
                  enabled: true,
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a usage source is added once its URL checks out, then removed after asking, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const hub = HtmlLocator.role("heading", { name: "hub.example.com", level: 3 });
      yield* play.expect(Locator.text("No usage sources yet")).toExist();
      yield* play.click(addSourceMenu);
      yield* play.click(usageKind("CLIProxyAPI hub"));
      yield* play.type(HtmlLocator.label("Hub URL"), "ftp://hub.example.com");
      yield* play.click(usageDialogButton("Add source"));
      yield* play
        .expect(Locator.text("Enter an http:// or https:// URL without a user name or password."))
        .toExist();
      yield* play.expect(Locator.text("Enter the management key.")).toExist();
      yield* play.type(HtmlLocator.label("Hub URL"), "https://hub.example.com");
      yield* play.type(HtmlLocator.label("Management key"), "secret");
      yield* play.click(usageDialogButton("Add source"));
      yield* play.expect(Locator.text("Added hub.example.com")).toExist();
      yield* play.expect(hub).toExist();
      yield* play
        .expect(Locator.text("CLIProxyAPI hub · https://hub.example.com", { exact: false }))
        .toExist();
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.usageLimitSources), [
        "cliproxy-hub.example.com",
      ]);

      yield* play.click(HtmlLocator.role("button", { name: "More actions for hub.example.com" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Remove" }));
      yield* play.expect(Locator.text("Remove hub.example.com?")).toExist();
      yield* play.click(usageDialogButton("Remove"));
      yield* play.expect(Locator.text("Removed hub.example.com")).toExist();
      yield* play.expect(hub).toHaveCount(0);
      assert.deepStrictEqual(Object.keys(host.serverConfig.settings.usageLimitSources), []);
    }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "GitHub Copilot asks before saving its sign-in without a keychain, and sends the answer, as apps/web (#65087)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const copilot = providerRow("GitHub Copilot");
      yield* play.expect(copilot).toExist();
      yield* play.click(copilot);
      yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));
      yield* play
        .expect(Locator.text("Choose how to save your sign-in below.", { exact: false }))
        .toExist();
      yield* play
        .expect(Locator.text("GitHub Copilot found no system keychain on", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Save without encryption" }));
      yield* play.expect(Locator.text("Signed in.", { exact: false })).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.providerAuth.responses.map(({ response }) => response),
        [{ type: "plaintextStorage", allow: true }],
      );
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          providerAuth: {
            interactions: { githubCopilot: { type: "plaintextStorage", id: "copilot-storage" } },
          },
          serverConfig: {
            providers: [
              codex,
              provider({
                instanceId: "githubCopilot",
                displayName: "GitHub Copilot",
                status: "error",
                auth: { status: "unauthenticated" },
                setup: { canAuthenticate: true, canInstall: false },
              }),
            ],
            // Copilot starts off until someone turns it on.
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [ProviderInstanceId.make("githubCopilot")]: {
                  driver: ProviderDriverKind.make("githubCopilot"),
                  enabled: true,
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a provider's install says it runs the vendor's own installer, as apps/web (#64332)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const select = providerRow("Claude");
      yield* play.expect(select).toExist();
      yield* play.click(select);
      yield* play
        .expect(
          Locator.text("Runs Anthropic's installer, which may also change your shell profile.", {
            exact: false,
          }),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [
              codex,
              provider({
                instanceId: "claudeAgent",
                displayName: "Claude",
                installed: false,
                version: null,
                status: "error",
                auth: { status: "unknown" },
                setup: { canInstall: true, canAuthenticate: true },
              }),
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "Copilot on the GitHub CLI's login shows Sign out disabled, saying why, as apps/web (#65757)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Manage account" }));
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Switch account" })).toExist();
      const signOut = HtmlLocator.role("menuitem", { name: "Sign out" });
      yield* play.expect(signOut).toHaveAttribute("aria-disabled", "true");
      yield* play
        .expect(signOut)
        .toHaveAttribute(
          "aria-description",
          "Copilot is using your GitHub CLI login, so you can't sign out here. Use Switch account to give Copilot its own login.",
        );
    }).pipe(
      Effect.provide(
        providersApp(
          `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=githubCopilot`,
          {
            serverConfig: {
              providers: [
                codex,
                provider({
                  instanceId: "githubCopilot",
                  displayName: "GitHub Copilot",
                  auth: { status: "authenticated", canLogout: false },
                  setup: { canAuthenticate: true, canInstall: false },
                }),
              ],
            },
          },
        ),
      ),
    ),
);
const copilotSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("githubCopilot")]: {
      driver: ProviderDriverKind.make("githubCopilot"),
      enabled: true,
    },
  },
};

const signedInCopilot = (canLogout: boolean) =>
  provider({
    instanceId: "githubCopilot",
    displayName: "GitHub Copilot",
    auth: { status: "authenticated", canLogout },
    setup: { canAuthenticate: true, canInstall: false },
  });

it.effect(
  "signing out of GitHub Copilot asks first, saying what else it signs out, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const auth = (yield* PlayServers).primary.providerAuth;
      yield* play.click(providerRow("GitHub Copilot"));
      const confirm = HtmlLocator.role("alertdialog");
      yield* play.click(HtmlLocator.role("button", { name: "Manage account" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Sign out" }));
      yield* play
        .expect(
          Locator.inside(
            confirm,
            Locator.text("This stops running threads that share this sign-in.", { exact: false }),
          ),
        )
        .toExist();
      yield* play
        .expect(
          Locator.inside(
            confirm,
            Locator.text("This also signs out Copilot in the terminal", { exact: false }),
          ),
        )
        .toExist();
      yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Cancel" })));
      assert.lengthOf(auth.logouts, 0);

      yield* play.click(HtmlLocator.role("button", { name: "Manage account" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Sign out" }));
      yield* play.click(Locator.inside(confirm, HtmlLocator.role("button", { name: "Sign out" })));
      yield* play.expect(Locator.text("Signed out of GitHub Copilot", { exact: false })).toExist();
      assert.lengthOf(auth.logouts, 1);
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [codex, signedInCopilot(true)],
            settings: copilotSettings,
          },
        }),
      ),
    ),
);

it.effect("a browser sign-in offers to copy its link, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(providerRow("Claude"));
    yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Copy sign-in link" })).toExist();
  }).pipe(
    Effect.provide(
      providersApp("/settings/providers", {
        providerAuth: {
          interactions: {
            claudeAgent: {
              type: "browser",
              id: "claude-browser",
              url: "https://claude.example.com/sign-in",
              requiresConsent: false,
            },
          },
        },
        serverConfig: {
          providers: [
            codex,
            provider({
              instanceId: "claudeAgent",
              displayName: "Claude",
              auth: { status: "unauthenticated" },
              setup: { canAuthenticate: true, canInstall: false },
            }),
          ],
        },
      }),
    ),
  ),
);

const PROJECT = ProjectId.make("proj-1");
const projectKey = scopeProjectKey({
  environmentId: PRIMARY_ENVIRONMENT_ID,
  id: PROJECT,
  workspaceRoot: "/workspace/codething-mvp",
} as ProjectItem);

it.effect(
  "with a project picked, a provider's switch turns it off for that project only, says so, and resets to the device setting, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const overrideOf = () =>
        host.serverConfig.settings.projectSettingsOverrides[PROJECT]?.providerInstances?.[
          ProviderInstanceId.make("claudeAgent")
        ]?.enabled;
      yield* play.click(providerRow("Claude"));
      yield* play
        .expect(
          Locator.text(
            "Turning it on or off applies to this project. Everything below applies to the whole environment.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: false }))
        .toExist();
      assert.strictEqual(overrideOf(), false);
      assert.notStrictEqual(
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make("claudeAgent")]
          ?.enabled,
        false,
      );
      yield* play.click(
        HtmlLocator.role("button", {
          name: "Overridden for this project. Show where this value comes from",
        }),
      );
      yield* play
        .expect(Locator.inside(HtmlLocator.role("listitem"), Locator.text("Device")))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Reset Claude enablement to default" }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }))
        .toExist();
      assert.strictEqual(overrideOf(), undefined);
    }).pipe(
      Effect.provide(
        providersApp(`/settings/providers?project=${encodeURIComponent(projectKey)}`, {
          capabilities: { ...DEFAULT_CAPABILITIES, projectProviderInstanceOverrides: true },
        }),
      ),
    ),
);

it.effect(
  "a provider's menu reinstalls a working program and removes the runtime T3 Code downloaded, after asking, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "More actions for Antigravity" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Reinstall Antigravity" }));
      yield* play.expect(HtmlLocator.role("menu")).toHaveCount(0);
      assert.strictEqual(server.providerInstall.starts.length, 1);

      yield* play.click(HtmlLocator.role("button", { name: "More actions for Antigravity" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Remove downloaded runtime" }));
      yield* play
        .expect(
          Locator.text(
            "Remove the downloaded Antigravity runtime from Local? Google sign-in and thread history are kept.",
            { exact: false },
          ),
        )
        .toExist();
      assert.strictEqual(server.providerInstall.removals.length, 0);
      yield* play.click(HtmlLocator.role("button", { name: "Remove" }));
      yield* play.expect(Locator.text("Removed the downloaded runtime")).toExist();
      assert.strictEqual(server.providerInstall.removals.length, 1);
      yield* play.click(HtmlLocator.role("button", { name: "More actions for Antigravity" }));
      yield* play
        .expect(HtmlLocator.role("menuitem", { name: "Remove downloaded runtime" }))
        .toHaveCount(0);
    }).pipe(
      Effect.provide(
        providersApp(
          `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=antigravity`,
          {
            providerInstall: { downloaded: ["antigravity"] },
            serverConfig: {
              providers: [
                codex,
                provider({
                  instanceId: "antigravity",
                  displayName: "Antigravity",
                  setup: { canInstall: true, canAuthenticate: true },
                }),
              ],
            },
          },
        ),
      ),
    ),
);

it.effect(
  "a usage source the server can't read says why, and one a policy manages stays as it is, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Hub returned 401")).toExist();
      yield* play.expect(Locator.text("Hub returned 500")).toHaveCount(0);
      yield* play
        .expect(HtmlLocator.role("group", { name: "Gateway" }))
        .toHaveAttribute("aria-description", "Managed by Acme.");
      yield* play
        .expect(HtmlLocator.role("button", { name: "More actions for hub.example.com" }))
        .toExist();
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [codex, claude],
            managedPolicy: { organization: "Acme", lockedSettings: ["usageLimitSources.gateway"] },
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              usageLimitSources: {
                [UsageLimitSourceId.make("hub")]: {
                  kind: "cliproxy",
                  url: "https://hub.example.com",
                  managementKey: "",
                  enabled: true,
                },
                [UsageLimitSourceId.make("gateway")]: {
                  kind: "http",
                  label: "Gateway",
                  url: "https://gateway.example.com/quota",
                  managementKey: "",
                  enabled: false,
                },
              },
            },
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy",
                label: "hub.example.com",
                checkedAt: "2026-11-26T00:00:00.000Z",
                accounts: [],
                error: "Hub returned 401",
              },
              {
                id: UsageLimitSourceId.make("gateway"),
                kind: "http",
                label: "Gateway",
                checkedAt: "2026-11-26T00:00:00.000Z",
                accounts: [],
                error: "Hub returned 500",
              },
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "a text generator moved to a new URL leaves its key behind, saves while off, and one a policy manages stays as it is, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const local = ProviderInstanceId.make("local");
      yield* play
        .expect(HtmlLocator.role("group", { name: "OpenAI" }))
        .toHaveAttribute("aria-description", "Managed by Acme.");
      yield* play.click(HtmlLocator.role("button", { name: "More actions for 127.0.0.1:1234" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Edit" }));
      const url = HtmlLocator.role("textbox", { name: "Base URL" });
      yield* play.type(url, "http://127.0.0.1:5678/v1");
      yield* play
        .expect(
          Locator.text(
            "The saved key isn't sent to a new URL. Enter it again if the new URL needs it.",
          ),
        )
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(Locator.text("Saved 127.0.0.1:5678")).toExist();
      yield* play.expect(url).toHaveCount(0);
      const saved = host.serverConfig.settings.textGenerators[local];
      assert.strictEqual(saved?.baseUrl, "http://127.0.0.1:5678/v1");
      assert.strictEqual(saved?.apiKey, "");
      assert.strictEqual(saved?.enabled, false);
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [codex, claude],
            managedPolicy: { organization: "Acme", lockedSettings: ["textGenerators.openai"] },
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              textGenerators: {
                [ProviderInstanceId.make("openai")]: {
                  kind: "openaiCompatible",
                  baseUrl: "https://api.openai.com/v1",
                  apiKey: "sk-saved",
                  enabled: true,
                },
                [ProviderInstanceId.make("local")]: {
                  kind: "openaiCompatible",
                  baseUrl: "http://127.0.0.1:1234/v1",
                  apiKey: "sk-saved",
                  enabled: false,
                },
              },
            },
          },
        }),
      ),
    ),
);

it.effect(
  "a provider page reopened before the server's config arrives shows each provider's fetched status, as apps/web (#65586)",
  () => {
    const history = Router.memoryHistory("/settings/providers");
    const held = Deferred.makeUnsafe<void>();
    const primary = { serverConfig: { providers: [codex, claude] } };
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(providerRow("Claude")).toHaveText(/Signed in/);
        yield* (yield* Router.Router).navigate("/settings/general");
        yield* play.expect(providerRow("Claude")).toHaveCount(0);
      }).pipe(
        Effect.provide(Layer.mergeAll(makePlayApp({ history, primary }), TestGlobalEvents.layer)),
      );
      // Reloaded with the server holding its config: the page reads what it fetched before.
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* (yield* Router.Router).back;
        yield* play.expect(providerRow("Claude")).toHaveText(/Signed in/);
        yield* play.expect(providerRow("Codex")).toHaveText(/Signed in/);
        yield* play.expect(Locator.text("Checking provider status")).toHaveCount(0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            makePlayApp({
              history,
              primary: { ...primary, transport: (host) => host.setDeferInitialConfig(held) },
            }),
            TestGlobalEvents.layer,
          ),
        ),
      );
    });
  },
);

it.effect(
  "a provider whose latest version could not be looked up says so, and the page names its machine, as apps/web (#64432)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Could not check for provider updates:", { exact: false }))
        .toExist();
      yield* play.expect(Locator.text("(Codex)", { exact: false })).toExist();
      yield* play.expect(Locator.text("Could not check for updates")).toExist();
      yield* play
        .expect(
          Locator.text(
            "This machine could not look up the latest version. A newer one may be out.",
          ),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [
              provider({
                ...CODEX_ENCODED,
                version: "0.50.0",
                versionAdvisory: {
                  status: "unknown",
                  currentVersion: "0.50.0",
                  latestVersion: null,
                  updateCommand: "npm install -g @openai/codex@latest",
                  canUpdate: true,
                  checkFailed: true,
                  checkedAt: null,
                  message: null,
                },
              }),
              claude,
            ],
          },
        }),
      ),
    ),
);

it.effect("an Antigravity on an API key offers Reconnect, not Switch account, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: "Reconnect" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Switch account" })).toHaveCount(0);
  }).pipe(
    Effect.provide(
      providersApp(
        `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=antigravity`,
        {
          serverConfig: {
            providers: [
              codex,
              provider({
                instanceId: "antigravity",
                displayName: "Antigravity",
                auth: { status: "authenticated", type: "gemini-api-key" },
                setup: { canInstall: true, canAuthenticate: true },
              }),
            ],
          },
        },
      ),
    ),
  ),
);

it.effect("a signed-out account row says what apps/web says", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Sign in to use it here.")).toExist();
  }).pipe(
    Effect.provide(
      providersApp(
        `/settings/providers?environmentId=${PRIMARY_ENVIRONMENT_ID}&instanceId=claudeAgent`,
        {
          serverConfig: {
            providers: [
              codex,
              provider({
                instanceId: "claudeAgent",
                displayName: "Claude",
                auth: { status: "unauthenticated" },
                setup: { canAuthenticate: true, canInstall: false },
              }),
            ],
          },
        },
      ),
    ),
  ),
);

it.effect("copying a sign-in link records consent, as opening it does, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const auth = (yield* PlayServers).primary.providerAuth;
    const copied: Array<string> = [];
    vi.stubGlobal("navigator", {
      ...globalThis.navigator,
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    yield* play.click(providerRow("Claude"));
    yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));
    yield* play.click(HtmlLocator.role("button", { name: "Copy sign-in link" }));
    assert.deepStrictEqual(copied, ["https://claude.example.com/sign-in"]);
    assert.deepStrictEqual(
      auth.responses.map((input) => input.instanceId),
      ["claudeAgent"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      providersApp("/settings/providers", {
        providerAuth: {
          interactions: {
            claudeAgent: {
              type: "browser",
              id: "claude-browser",
              url: "https://claude.example.com/sign-in",
              requiresConsent: true,
            },
          },
        },
        serverConfig: {
          providers: [
            codex,
            provider({
              instanceId: "claudeAgent",
              displayName: "Claude",
              auth: { status: "unauthenticated" },
              setup: { canAuthenticate: true, canInstall: false },
            }),
          ],
        },
      }),
    ),
  ),
);

const local = ProviderInstanceId.make("local");
const withTextGeneration = (instanceId: ProviderInstanceId, model: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  textGenerators: {
    [local]: {
      kind: "openaiCompatible" as const,
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "",
      enabled: true,
    },
  },
  textGenerationModelSelection: { instanceId, model },
});

it.effect("turning off the provider that writes titles resets that choice, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const host = (yield* PlayServers).primary.host;
    yield* play.click(providerRow("Claude"));
    yield* play.click(HtmlLocator.role("switch", { name: "Enable Claude", checked: true }));
    yield* play
      .expect(HtmlLocator.role("switch", { name: "Enable Claude", checked: false }))
      .toExist();
    assert.deepStrictEqual(
      host.serverConfig.settings.textGenerationModelSelection,
      DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
    );
  }).pipe(
    Effect.provide(
      providersApp("/settings/providers", {
        serverConfig: {
          providers: [codex, claude],
          settings: withTextGeneration(ProviderInstanceId.make("claudeAgent"), "claude-haiku"),
        },
      }),
    ),
  ),
);

it.effect(
  "turning off a provider keeps a custom text generator chosen to write titles, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      yield* play.click(providerRow("Codex"));
      yield* play.click(HtmlLocator.role("switch", { name: "Enable Codex", checked: true }));
      yield* play
        .expect(HtmlLocator.role("switch", { name: "Enable Codex", checked: false }))
        .toExist();
      assert.deepStrictEqual(host.serverConfig.settings.textGenerationModelSelection, {
        instanceId: local,
        model: "qwen-coder",
      });
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [codex, claude],
            settings: withTextGeneration(local, "qwen-coder"),
          },
        }),
      ),
    ),
);

it.effect("a provider accent takes shorthand hex from Add color, as apps/web (#68392)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(providerRow("Claude"));
    yield* play.click(HtmlLocator.role("button", { name: "Add accent color for Claude" }));
    yield* play.type(HtmlLocator.label("Custom hex accent color"), "F80");
    yield* play.click(HtmlLocator.role("button", { name: "Add color" }));
    yield* play.click(HtmlLocator.role("button", { name: "Change accent color for Claude" }));
    yield* play.expect(HtmlLocator.label("Custom hex accent color")).toHaveValue("#ff8800");
  }).pipe(Effect.provide(providersApp("/settings/providers"))),
);

it.effect(
  "a held or modified Escape keeps a custom model's edits; a fresh one cancels, as apps/web (#70482)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(providerRow("Codex")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Edit my-model" }));
      const displayName = Locator.attr("id", "custom-model-name-my-model");
      yield* play.type(displayName, "Renamed");
      // Held on from closing an option menu, or pressed with a modifier, Escape keeps the draft.
      yield* play.keydown(displayName, "Escape", { repeat: true });
      yield* play.expectIgnored();
      yield* play.keydown(displayName, "Escape", { shift: true });
      yield* play.expectIgnored();
      yield* play.expect(displayName).toHaveValue("Renamed");
      yield* play.keydown(displayName, "Escape");
      yield* play.expect(displayName).toBeAbsent();
    }).pipe(
      Effect.provide(
        providersApp("/settings/providers", {
          serverConfig: {
            providers: [
              provider({
                ...CODEX_ENCODED,
                models: [
                  ...CODEX_ENCODED.models,
                  { slug: "my-model", name: "my-model", isCustom: true, capabilities: null },
                ],
              }),
              claude,
            ],
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { customModels: [{ slug: "my-model", name: "my-model" }] },
                },
              },
            },
          },
        }),
      ),
    ),
);
