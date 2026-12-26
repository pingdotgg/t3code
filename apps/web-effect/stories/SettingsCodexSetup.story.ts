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
        .expect(Locator.text("Finish signing in in your browser.", { exact: false }))
        .toExist();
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
    yield* play.expect(Locator.text("Open ChatGPT sign-in", { exact: false })).toExist();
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
    yield* play.expect(Locator.text("Signed in as me@example.com.", { exact: false })).toExist();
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
