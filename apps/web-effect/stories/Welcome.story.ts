import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type ServerProvider } from "@t3tools/contracts/server";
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
import { openedTabs } from "../testkit/FakeBrowser.ts";
import { provider } from "../testkit/FakeServer.ts";
import {
  DEFAULT_CAPABILITIES,
  makePlayApp,
  PlayServers,
  type PlayAppOptions,
  type PlayHost,
} from "../testkit/PlayApp.ts";

const readyClaude = provider({ instanceId: "claudeAgent", displayName: "Claude" });

const missingClaude = provider({
  instanceId: "claudeAgent",
  displayName: "Claude",
  installed: false,
  version: null,
  status: "error",
  auth: { status: "unknown" },
  setup: { canInstall: true, canAuthenticate: true },
});

const welcomeApp = (
  url: string,
  providers: ReadonlyArray<ServerProvider>,
  primary: Omit<PlayHost, "environmentId"> = {},
  options: PlayAppOptions = {},
) =>
  Layer.mergeAll(
    makePlayApp({
      url,
      ...options,
      primary: {
        serverConfig: { providers },
        projects: {
          agentSessions: [
            {
              path: "/Users/memory/code/t3code",
              title: "t3code",
              sources: ["claudeAgent"],
              threadCount: 12,
              lastActiveAt: "2026-11-25T10:00:00.000Z",
            },
          ],
        },
        ...primary,
      },
    }),
    TestGlobalEvents.layer,
  );

it.effect("welcome reads no agent history until asked, then lists the projects it found", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;

    yield* play.expect(Locator.text("Bring in your projects", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /Review all/ })).toBeAbsent();
    assert.strictEqual(server.projects.agentSessionScans.length, 0);
    yield* play.click(HtmlLocator.role("button", { name: "Find my projects" }));
    yield* play.click(HtmlLocator.role("button", { name: /Review all/ }));
    yield* play.expect(Locator.text("/Users/memory/code/t3code", { exact: false })).toExist();
    assert.strictEqual(
      server.host.serverConfig.settings.providerInstances[ProviderInstanceId.make("claudeAgent")]
        ?.usageAccess,
      "allowed",
    );
  }).pipe(Effect.provide(welcomeApp("/welcome", [readyClaude]))),
);

it.effect(
  "Settings' import link reviews this computer's projects, imports the picked one, and lands in a new thread there, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const server = (yield* PlayServers).primary;
      yield* play.expect(Locator.text("/Users/memory/code/t3code", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("checkbox", { name: /t3code/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
      yield* play.expect(Locator.text("Imported 12 threads", { exact: false })).toExist();
      const imported = server.shell
        .current()
        .projects.find((row) => row.workspaceRoot === "/Users/memory/code/t3code");
      assert.isDefined(imported);
      // A new thread in the imported project, not the home page's last thread.
      const route = router.location().route;
      assert.strictEqual(route._tag, "Draft");
    }).pipe(Effect.provide(welcomeApp("/welcome#projects:local", []))),
);

it.effect("the importer Settings opened goes back to Settings with Back, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(Locator.text("/Users/memory/code/t3code", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Back" }));
    const route = router.location().route;
    assert.strictEqual(route._tag, "SettingsSection");
    assert.deepStrictEqual("params" in route ? route.params : null, { section: "projects" });
  }).pipe(Effect.provide(welcomeApp("/welcome#projects:local", [readyClaude]))),
);

it.effect(
  "a held or modified Escape stays on Welcome; a fresh one goes back, as apps/web (#70507)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.expect(Locator.text("/Users/memory/code/t3code", { exact: false })).toExist();
      // Held on from closing a dialog, or pressed with a modifier, Escape keeps the page.
      yield* play.press("Escape", { repeat: true });
      yield* play.expectIgnored();
      yield* play.press("Escape", { shift: true });
      yield* play.expectIgnored();
      assert.strictEqual(router.location().route._tag, "Welcome");
      yield* play.press("Escape");
      assert.strictEqual(router.location().route._tag, "SettingsSection");
    }).pipe(Effect.provide(welcomeApp("/welcome#projects:local", [readyClaude]))),
);

it.effect("agent setup opened from another page goes back there with Back (#63541)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* router.navigate("/welcome#agents:local");
    yield* play.click(HtmlLocator.role("button", { name: "Back" }));
    assert.strictEqual(router.location().url, "/settings/general");
  }).pipe(Effect.provide(welcomeApp("/settings/general", [missingClaude]))),
);

it.effect("agent setup a browser sign-in returned to offers no Back (#63541)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The entry before this first one is the sign-in site.
    yield* play.expect(HtmlLocator.role("button", { name: "Set up Claude" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Back" })).toBeAbsent();
  }).pipe(Effect.provide(welcomeApp("/welcome#agents:local", [missingClaude]))),
);

it.effect("an import link for another computer leaves welcome instead of using this one", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(HtmlLocator.role("complementary", { name: "Sidebar" })).toExist();
    yield* play.expect(Locator.text("Set up your agents", { exact: false })).toBeAbsent();
    assert.notMatch(router.location().url, /^\/welcome/);
  }).pipe(Effect.provide(welcomeApp("/welcome#projects:elsewhere", [readyClaude]))),
);

it.effect("a resume link for another known computer sets that computer up, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    // The build box still needs Claude Code, though this computer's is ready.
    yield* play.expect(HtmlLocator.role("button", { name: "Set up Claude" })).toExist();
    yield* play.expect(Locator.text("Bring in your projects", { exact: false })).toBeAbsent();
    assert.match(router.location().url, /^\/welcome/);
  }).pipe(
    Effect.provide(
      welcomeApp(
        "/welcome#agents:remote-env",
        [readyClaude],
        {},
        {
          saved: [
            {
              environmentId: EnvironmentId.make("remote-env"),
              label: "Build box",
              serverConfig: { providers: [missingClaude] },
            },
          ],
        },
      ),
    ),
  ),
);

it.effect("welcome without an agent scans nothing and starts", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const server = (yield* PlayServers).primary;

    yield* play.expect(Locator.text("Set up your agents", { exact: false })).toExist();
    yield* play.expect(Locator.text("Find my projects", { exact: false })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Start without an agent" }));
    assert.notMatch(router.location().url, /^\/welcome/);
    assert.strictEqual(server.projects.agentSessionScans.length, 0);
  }).pipe(Effect.provide(welcomeApp("/welcome", []))),
);

it.effect("welcome installs Claude Code, then signs in with a pasted code (#49783)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Set up your agents.", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("Projects · after your first agent is ready", { exact: false }))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Set up Claude" }));
    yield* play.expect(Locator.text("Installed · 1.0.0", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Open claude.ai" }));
    assert.deepStrictEqual(yield* openedTabs, ["https://claude.ai/oauth/authorize?memory=1"]);
    yield* play
      .expect(
        Locator.text("claude.ai shows a code when you finish. Paste it here.", { exact: false }),
      )
      .toExist();
    yield* play.type(HtmlLocator.label("Code from claude.ai"), "code-123");
    yield* play.click(HtmlLocator.role("button", { name: "Finish" }));
    yield* play.expect(Locator.text("You're set.", { exact: false })).toExist();
    yield* play.expect(Locator.text("Bring in your projects", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      welcomeApp("/welcome", [missingClaude], {
        providerAuth: {
          interactions: {
            claudeAgent: {
              type: "browser",
              id: "interaction-1",
              url: "https://claude.ai/oauth/authorize?memory=1",
              requiresConsent: false,
              acceptsCallback: true,
            },
          },
        },
      }),
    ),
  ),
);

const failingCodex = provider({
  instanceId: "codex",
  displayName: "Codex",
  version: "0.51.0",
  status: "error",
  message: "Codex could not start.",
});

it.effect(
  "an agent's settings on welcome open that instance's provider settings, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("button", { name: "Details: Codex" }));
      const url = new URL(router.location().url, "http://localhost");
      assert.strictEqual(url.pathname, "/settings/providers");
      assert.strictEqual(url.searchParams.get("instanceId"), "codex");
    }).pipe(Effect.provide(welcomeApp("/welcome", [failingCodex]))),
);

it.effect("the usage data notice says the organization turned it off, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(Locator.text("Acme turned off product usage data.", { exact: false }))
      .toExist();
    yield* play
      .expect(Locator.text("collects pseudonymous product usage data", { exact: false }))
      .toHaveCount(0);
  }).pipe(
    Effect.provide(
      welcomeApp("/welcome", [readyClaude], {
        serverConfig: {
          providers: [readyClaude],
          managedPolicy: { organization: "Acme", lockedSettings: [], limits: { telemetry: false } },
        },
      }),
    ),
  ),
);

it.effect("the usage data notice says what locks this computer's telemetry off, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play
      .expect(
        Locator.text("Telemetry is off on this computer. Locked by DO_NOT_TRACK.", {
          exact: false,
        }),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      welcomeApp("/welcome", [readyClaude], {
        capabilities: { ...DEFAULT_CAPABILITIES, telemetryTiers: true },
        serverConfig: {
          providers: [readyClaude],
          observability: {
            logsDirectoryPath: "/workspace/.t3/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
            telemetry: {
              effectiveTier: "off",
              configuredTier: "full",
              lockedBy: "environment",
              lockDetail: "DO_NOT_TRACK",
            },
          },
        },
      }),
    ),
  ),
);

const signedOutCopilot = provider({
  instanceId: "githubCopilot",
  displayName: "GitHub Copilot",
  status: "error",
  auth: { status: "unauthenticated" },
  setup: { canInstall: false, canAuthenticate: true },
});

it.effect(
  "welcome guides a signed-out GitHub Copilot's sign-in and asks before saving it unencrypted, as apps/web (#65087)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Set up GitHub Copilot" }));
      yield* play
        .expect(Locator.text("GitHub Copilot found no system keychain on", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Save without encryption" }));
      yield* play.expect(Locator.text("You're set.", { exact: false })).toExist();
      assert.deepStrictEqual(
        (yield* PlayServers).primary.providerAuth.responses.map(({ response }) => response),
        [{ type: "plaintextStorage", allow: true }],
      );
    }).pipe(
      Effect.provide(
        welcomeApp("/welcome", [signedOutCopilot], {
          providerAuth: {
            interactions: { githubCopilot: { type: "plaintextStorage", id: "copilot-storage" } },
          },
        }),
      ),
    ),
);

const signedOutChatGpt = (runtimePaths: ServerProvider["runtimePaths"]) =>
  provider({
    instanceId: "codex",
    displayName: "Codex",
    status: "error",
    auth: { status: "unauthenticated" },
    setup: { canInstall: true, canAuthenticate: true },
    ...(runtimePaths === undefined ? {} : { runtimePaths }),
  });

const chatGptSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
  },
};

it.effect(
  "Set up moves a signed-out ChatGPT connection to the Codex CLI in its own folder, as apps/web (#67562)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      const host = server.host;
      yield* play.click(HtmlLocator.role("button", { name: "Set up Codex" }));
      // The CLI's own sign-in follows.
      yield* play.expect(Locator.text("Sign in at auth.openai.com", { exact: false })).toExist();
      assert.lengthOf(server.providerAuth.starts, 1);
      assert.deepStrictEqual(
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make("codex")]?.config,
        { setupMode: "existing", switchedFromChatGpt: true, homePath: "/home/me/.codex" },
      );
    }).pipe(
      Effect.provide(
        welcomeApp(
          "/welcome",
          [signedOutChatGpt({ homePath: "/home/me/.codex", shadowHomePath: null })],
          {
            serverConfig: {
              providers: [signedOutChatGpt({ homePath: "/home/me/.codex", shadowHomePath: null })],
              settings: chatGptSettings,
            },
            providerAuth: {
              interactions: {
                codex: {
                  type: "browser",
                  id: "interaction-codex",
                  url: "https://auth.openai.com/authorize?cli=1",
                  requiresConsent: false,
                  acceptsCallback: true,
                },
              },
            },
          },
        ),
      ),
    ),
);
