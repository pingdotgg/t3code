import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthInteraction } from "@t3tools/contracts/providerSetup";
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
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { provider, replay } from "../testkit/FakeServer.ts";
import {
  makePlayApp,
  PlayServers,
  type PlayAppOptions,
  type PlayHost,
} from "../testkit/PlayApp.ts";

const INSTANCE = "codex_personal";

const signedOutCodex = provider({
  instanceId: INSTANCE,
  driver: "codex",
  displayName: "Codex",
  installed: false,
  version: null,
  status: "error",
  auth: { status: "unauthenticated" },
  setup: { canInstall: true, canAuthenticate: true },
});

// The Codex runtime T3 Code installs and signs in itself.
const managedCodex: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make(INSTANCE)]: {
      driver: ProviderDriverKind.make("codex"),
      config: { setupMode: "managed" },
    },
  },
};

const chatGptPage: ProviderAuthInteraction = {
  type: "browser",
  id: "interaction-chatgpt",
  url: "https://auth.openai.com/authorize?fake=1",
  requiresConsent: false,
  acceptsCallback: true,
};

// A server on this computer, which takes the ChatGPT redirect itself.
const LOOPBACK = "http://127.0.0.1:3773";

const codexHost = (
  host: Omit<PlayHost, "environmentId"> = {},
): Omit<PlayHost, "environmentId"> => ({
  serverConfig: { providers: [replay, signedOutCodex], settings: managedCodex },
  providerAuth: { interactions: { [INSTANCE]: chatGptPage } },
  ...host,
});

const codexApp = (options: PlayAppOptions = {}) =>
  Layer.mergeAll(
    makePlayApp({
      url: `/settings/providers?instanceId=${INSTANCE}`,
      primary: codexHost({ origin: LOOPBACK }),
      ...options,
    }),
    TestGlobalEvents.layer,
  );

const redirectField = HtmlLocator.label("ChatGPT sign-in redirect URL");

it.effect(
  "Continue with ChatGPT installs the runtime, opens the sign-in page, and connects a pasted redirect",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play
        .expect(Locator.text("Use your ChatGPT subscription.", { exact: false }))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
      yield* play
        .expect(Locator.text("Waiting for you to finish in your browser…", { exact: false }))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Cancel sign-in" })).toExist();
      assert.strictEqual(server.providerInstall.starts.length, 1);
      assert.deepStrictEqual(yield* openedTabs, [chatGptPage.url]);
      // This computer's server gets the callback itself; the paste fallback stays folded.
      yield* play.expect(redirectField).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Having trouble signing in?" }));
      yield* play.type(redirectField, "http://localhost:1455/cb");
      yield* play.click(HtmlLocator.role("button", { name: "Connect" }));
      yield* play.expect(redirectField).toBeAbsent();
      assert.deepStrictEqual(
        server.providerAuth.completions.map((completion) => completion.callbackUrl),
        ["http://localhost:1455/cb"],
      );
    }).pipe(Effect.provide(codexApp())),
);

it.effect("a remote environment shows the paste-back fallback unfolded", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
    yield* play.expect(HtmlLocator.role("link", { name: "Open sign-in page" })).toExist();
    yield* play.expect(redirectField).toExist();
  }).pipe(Effect.provide(codexApp({ primary: codexHost() }))),
);

it.effect("a saved ChatGPT profile offers Reconnect and the account picker, on that profile", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(HtmlLocator.role("button", { name: "Reconnect account" }));
    yield* play.expect(Locator.text("Reconnect ChatGPT", { exact: false })).toExist();
    yield* play
      .expect(HtmlLocator.role("radio", { name: /work@example\.com/ }))
      .toHaveAttribute("aria-checked", "true");
    yield* play.expect(HtmlLocator.role("button", { name: "Remove connection" })).toExist();
  }).pipe(
    Effect.provide(
      codexApp({
        primary: codexHost({
          origin: LOOPBACK,
          serverConfig: {
            providers: [replay, { ...signedOutCodex, installed: true, version: "0.60.0" }],
            settings: managedCodex,
          },
          providerAuth: {
            interactions: { [INSTANCE]: chatGptPage },
            methods: {
              [INSTANCE]: [
                {
                  id: "chatgpt-profile:work",
                  name: "work@example.com",
                  description: null,
                  type: "agent",
                  canRemove: true,
                  accountEmail: "work@example.com",
                },
              ],
            },
          },
        }),
      }),
    ),
  ),
);

it.effect("the desktop app catches the redirect and finishes the sign-in", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const server = (yield* PlayServers).primary;
    yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
    yield* play.expect(Locator.text("Signed in with ChatGPT.", { exact: false })).toExist();
    assert.deepStrictEqual(
      server.providerAuth.completions.map((completion) => completion.callbackUrl),
      ["http://localhost:1455/auth/callback?code=x"],
    );
  }).pipe(
    Effect.provide(
      codexApp({
        desktop: {
          ...DESKTOP_WINDOW,
          receiveProviderAuthCallback: async () => "http://localhost:1455/auth/callback?code=x",
          cancelProviderAuthCallback: async () => undefined,
          openExternal: async () => true,
        },
      }),
    ),
  ),
);

const REMOTE = EnvironmentId.make("env-remote");

it.effect("a remote environment signs in on the local primary one and imports the profile", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const servers = yield* PlayServers;
    yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
    yield* play.expect(Locator.text("Signed in as me@example.com", { exact: false })).toExist();
    yield* play.expect(Locator.text("Signed in to Codex", { exact: false })).toExist();
    assert.deepStrictEqual(yield* openedTabs, [chatGptPage.url]);
    assert.strictEqual(servers.get(REMOTE).providerAuth.imports.length, 1);
    // The handoff's sign-in has no paste-back field of its own.
    yield* play.expect(redirectField).toBeAbsent();
  }).pipe(
    Effect.provide(
      codexApp({
        url: `/settings/providers?machine=${REMOTE}&instanceId=${INSTANCE}`,
        primary: codexHost({
          origin: LOOPBACK,
          providerAuth: {
            interactions: { [INSTANCE]: chatGptPage },
            chatGptAccount: "me@example.com",
          },
        }),
        saved: [
          {
            environmentId: REMOTE,
            label: "Build box",
            ...codexHost({
              serverConfig: {
                providers: [replay, { ...signedOutCodex, installed: true, version: "0.60.0" }],
                settings: managedCodex,
              },
            }),
          },
        ],
      }),
    ),
  ),
);

const signedInCodex = {
  ...signedOutCodex,
  installed: true,
  version: "0.60.0",
  status: "ready" as const,
  auth: { status: "authenticated" as const, email: "me@example.com" },
};

const savedProfile = {
  id: "chatgpt-profile:work",
  name: "work@example.com",
  description: null,
  type: "agent" as const,
  canRemove: true,
  accountEmail: "work@example.com",
};

const signedInApp = codexApp({
  primary: codexHost({
    origin: LOOPBACK,
    serverConfig: { providers: [replay, signedInCodex], settings: managedCodex },
    providerAuth: {
      interactions: { [INSTANCE]: chatGptPage },
      methods: { [INSTANCE]: [savedProfile] },
    },
  }),
});

const manageAccount = HtmlLocator.role("button", { name: "Manage account" });
const confirmDialog = HtmlLocator.role("alertdialog");

it.effect("signing out of Codex asks first, then says it signed out, as apps/web (#65586)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const auth = (yield* PlayServers).primary.providerAuth;
    yield* play.click(manageAccount);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Sign out" }));
    yield* play
      .expect(Locator.inside(confirmDialog, Locator.text("Sign out of Codex?", { exact: false })))
      .toExist();
    yield* play.click(
      Locator.inside(confirmDialog, HtmlLocator.role("button", { name: "Cancel" })),
    );
    assert.lengthOf(auth.logouts, 0);

    yield* play.click(manageAccount);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Sign out" }));
    yield* play.click(
      Locator.inside(confirmDialog, HtmlLocator.role("button", { name: "Sign out" })),
    );
    yield* play.expect(Locator.text("Signed out of Codex", { exact: false })).toExist();
    assert.lengthOf(auth.logouts, 1);
  }).pipe(Effect.provide(signedInApp)),
);

it.effect(
  "Switch account picks a saved ChatGPT account, and removing one asks first, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const auth = (yield* PlayServers).primary.providerAuth;
      yield* play.click(manageAccount);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Switch account" }));
      yield* play.expect(Locator.text("Switch ChatGPT account", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Remove connection" }));
      yield* play
        .expect(
          Locator.inside(
            confirmDialog,
            Locator.text("Remove the connection to work@example.com?", { exact: false }),
          ),
        )
        .toExist();
      assert.lengthOf(auth.removals, 0);
      yield* play.click(
        Locator.inside(confirmDialog, HtmlLocator.role("button", { name: "Remove connection" })),
      );
      yield* play.expect(HtmlLocator.role("radio", { name: /work@example\.com/ })).toBeAbsent();
      assert.deepStrictEqual(
        auth.removals.map((removal) => removal.methodId),
        ["chatgpt-profile:work"],
      );
    }).pipe(Effect.provide(signedInApp)),
);

it.effect("Codex says Preparing sign-in… until it can sign in, as apps/web (#65586)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Preparing sign-in…", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Continue with ChatGPT" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      codexApp({
        primary: codexHost({
          serverConfig: {
            providers: [
              replay,
              { ...signedOutCodex, setup: { canInstall: true, canAuthenticate: false } },
            ],
            settings: managedCodex,
          },
        }),
      }),
    ),
  ),
);

it.effect(
  "Codex setup offers Retry when its status can't be read, and reads it again, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Could not read Codex setup status. Reconnect and try again."))
        .toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Retry" }));
      yield* play
        .expect(Locator.text("Could not read Codex setup status. Reconnect and try again."))
        .toHaveCount(0);
      yield* play.expect(HtmlLocator.role("button", { name: "Retry" })).toHaveCount(0);
    }).pipe(
      Effect.provide(
        codexApp({
          primary: codexHost({
            origin: LOOPBACK,
            providerAuth: { interactions: { [INSTANCE]: chatGptPage }, failedReads: 1 },
          }),
        }),
      ),
    ),
);

it.effect(
  "with several environments, Codex setup names the one a sign-in is for, as apps/web (#65586)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Sign in to use it on Local.")).toExist();
    }).pipe(
      Effect.provide(
        codexApp({
          saved: [{ environmentId: EnvironmentId.make("studio"), label: "Studio" }],
        }),
      ),
    ),
);

const codexHome = { homePath: "/home/me/.codex", shadowHomePath: null };

it.effect(
  "a ChatGPT connection switches to the Codex CLI in the folder it already uses, and back, as apps/web (#67562)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const host = (yield* PlayServers).primary.host;
      const saved = () =>
        host.serverConfig.settings.providerInstances[ProviderInstanceId.make(INSTANCE)];
      yield* play.expect(Locator.text("Switch to Codex CLI")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^Switch$/ }));
      yield* play
        .expect(Locator.inside(confirmDialog, Locator.text("Switch Codex to the CLI?")))
        .toExist();
      yield* play.click(
        Locator.inside(confirmDialog, HtmlLocator.role("button", { name: /^Switch$/ })),
      );
      yield* play.expect(HtmlLocator.role("button", { name: "Switch back" })).toExist();
      assert.deepStrictEqual(saved()?.config, {
        setupMode: "existing",
        switchedFromChatGpt: true,
        homePath: "/home/me/.codex",
      });
      yield* play.expect(Locator.text("Switch to Codex CLI")).toBeAbsent();

      yield* play.click(HtmlLocator.role("button", { name: "Switch back" }));
      yield* play.click(
        Locator.inside(confirmDialog, HtmlLocator.role("button", { name: "Switch back" })),
      );
      yield* play.expect(Locator.text("Switch to Codex CLI")).toExist();
      assert.deepStrictEqual(saved()?.config, {
        setupMode: "managed",
        homePath: "/home/me/.codex",
      });
    }).pipe(
      Effect.provide(
        codexApp({
          primary: codexHost({
            origin: LOOPBACK,
            serverConfig: {
              providers: [replay, { ...signedInCodex, runtimePaths: codexHome }],
              settings: managedCodex,
            },
          }),
        }),
      ),
    ),
);

it.effect(
  "an older server's ChatGPT connection says to update T3 Code to switch, as apps/web (#67562)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Update T3 Code on this environment to switch to the Codex CLI."))
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: /^Switch$/ })).toBeAbsent();
    }).pipe(Effect.provide(signedInApp)),
);
