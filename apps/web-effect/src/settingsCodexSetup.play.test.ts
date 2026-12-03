import { ProviderInstanceId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { CodexProviderFacts, CodexSetup } from "./components/settings/AgentsCodexSetup.ts";
import {
  pickerSelection,
  settleAuthorizationPage,
  settleProviderInstall,
} from "./components/settings/AgentsCodexSetupLogic.ts";
import type { AgentsAuthState } from "./domain/settings/AgentsModel.ts";
import type { AgentsInstallState } from "./domain/settings/AgentsProvidersModel.ts";
import { I18n } from "./i18n/I18n.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as SettingsAgentsApi from "./services/SettingsAgentsApi.ts";
import * as SettingsAgentsApiFixtures from "./services/SettingsAgentsApi.test-fixtures.ts";

const instanceId = ProviderInstanceId.make("codex_personal");

const idleAuth: AgentsAuthState = {
  instanceId,
  phase: "idle",
  flowId: null,
  url: null,
  userCode: null,
  consentInteractionId: null,
  message: null,
};

const install = (patch: Partial<AgentsInstallState>): AgentsInstallState => ({
  phase: "idle",
  operationId: null,
  downloadedBytes: 0,
  totalBytes: null,
  installedVersion: null,
  message: null,
  ...patch,
});

/** The memory API with this instance's sign-in and install pushed as the server pushes them. */
const testLayer = (options: {
  readonly auth?: AgentsAuthState;
  readonly install?: AgentsInstallState;
  /** A remote environment asks for a client callback, which the user completes by hand. */
  readonly address?: string;
}) =>
  LayersFixtures.makeTestWith(
    {},
    Layer.effect(
      SettingsAgentsApi.SettingsAgentsApi,
      Effect.gen(function* () {
        const base = yield* SettingsAgentsApi.SettingsAgentsApi;
        const authRef = yield* SubscriptionRef.make(options.auth ?? idleAuth);
        const installRef = yield* SubscriptionRef.make(options.install ?? install({}));
        return SettingsAgentsApi.SettingsAgentsApi.of({
          ...base,
          environmentAddress: Effect.succeed(options.address ?? null),
          providerAuthState: () => SubscriptionRef.get(authRef),
          providerAuthUpdates: () => SubscriptionRef.changes(authRef),
          providerInstallUpdates: () => SubscriptionRef.changes(installRef),
          startProviderInstall: () => {
            const done = install({ phase: "succeeded", installedVersion: "0.60.0" });
            return SubscriptionRef.set(installRef, done).pipe(Effect.as(done));
          },
          startProviderAuthMethod: ({ methodId }) => {
            const waiting: AgentsAuthState = {
              ...idleAuth,
              phase: "waiting",
              flowId: `flow-${methodId}`,
              url: "https://auth.openai.com/authorize?fake=1",
            };
            return SubscriptionRef.set(authRef, waiting).pipe(Effect.as(waiting));
          },
          completeProviderAuth: () => {
            const done: AgentsAuthState = {
              ...idleAuth,
              phase: "succeeded",
              flowId: "flow-chatgpt",
            };
            return SubscriptionRef.set(authRef, done).pipe(Effect.as(done));
          },
        });
      }),
    ).pipe(Layer.provide(SettingsAgentsApiFixtures.makeMemory())),
  );

const Host = Html.component({
  name: "CodexSetupHost",
  props: Schema.Struct({ provider: CodexProviderFacts, autoStart: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        CodexSetup(h, {
          props: {
            environmentId: null,
            instanceId,
            provider: h.props.provider,
            enabled: true,
            readOnly: false,
            autoStart: h.props.autoStart,
            allowExistingCli: true,
          },
        }),
    }),
});

const signedOut: CodexProviderFacts = {
  authenticated: false,
  email: null,
  canInstall: true,
  canAuthenticate: true,
};

it.effect("Continue with ChatGPT installs the runtime, then waits on the sign-in page", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, { provider: signedOut, autoStart: false });
    yield* play.expect(Locator.text("Use your ChatGPT subscription.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Use existing CLI" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
    yield* play.expect(Locator.text("Open sign-in page")).toExist();
    yield* play.expect(Locator.text("Finish signing in in your browser.")).toExist();
    // A local environment gets its callback itself; the paste fallback stays folded.
    yield* play.click(HtmlLocator.role("button", { name: "Having trouble signing in?" }));
    yield* play.type(HtmlLocator.label("ChatGPT sign-in redirect URL"), "http://localhost:1455/cb");
    yield* play.click(HtmlLocator.role("button", { name: "Connect" }));
    yield* play.expect(HtmlLocator.label("ChatGPT sign-in redirect URL")).toBeAbsent();
  }).pipe(Effect.provide(testLayer({}))),
);

it.effect("a remote environment shows the paste-back fallback unfolded", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, { provider: signedOut, autoStart: false });
    yield* play.click(HtmlLocator.role("button", { name: "Continue with ChatGPT" }));
    yield* play.expect(Locator.text("Open ChatGPT sign-in")).toExist();
    yield* play.expect(HtmlLocator.label("ChatGPT sign-in redirect URL")).toExist();
    yield* play.expect(Locator.text("Try sign-in in your browser")).toBeAbsent();
  }).pipe(Effect.provide(testLayer({ address: "https://box.example.ts.net" }))),
);

it.effect("a saved ChatGPT profile offers Reconnect, the picker and a different account", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, { provider: signedOut, autoStart: false });
    yield* play.click(HtmlLocator.role("button", { name: "Reconnect account" }));
    yield* play.expect(Locator.text("Reconnect ChatGPT")).toExist();
    yield* play.expect(Locator.text("work@example.com")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove connection" })).toExist();
  }).pipe(
    Effect.provide(
      testLayer({
        install: install({ phase: "succeeded", installedVersion: "0.60.0" }),
        auth: {
          ...idleAuth,
          methods: [
            {
              id: "chatgpt-profile:work",
              name: "work@example.com",
              description: null,
              type: "browser",
              canRemove: true,
              accountEmail: "work@example.com",
            },
          ],
        },
      }),
    ),
  ),
);

it.effect("a signed-in account offers Update Codex, Change account and Disconnect", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, {
      provider: { ...signedOut, authenticated: true, email: "me@example.com" },
      autoStart: false,
    });
    yield* play.expect(Locator.text("Signed in as me@example.com.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Update Codex" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Change account" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Disconnect" })).toExist();
    yield* play.expect(Locator.text("Manage usage")).toExist();
  }).pipe(
    Effect.provide(
      testLayer({
        install: install({
          phase: "succeeded",
          installedVersion: "0.60.0",
          version: "0.61.0",
          source: "managed",
        }),
      }),
    ),
  ),
);

it.effect("auto-start sets up the new account without a press", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, { provider: signedOut, autoStart: true });
    yield* play.expect(Locator.text("Open sign-in page")).toExist();
  }).pipe(Effect.provide(testLayer({}))),
);

describe("Codex setup logic", () => {
  it("a running install settles only with its own operation", () => {
    const started = install({ phase: "downloading", operationId: "op-1" });
    expect(
      settleProviderInstall(started, install({ phase: "succeeded", operationId: "op-0" })),
    ).toBe(undefined);
    expect(
      settleProviderInstall(
        started,
        install({ phase: "succeeded", operationId: "op-1", installedVersion: "1.0.0" }),
      ),
    ).toBe(true);
  });

  it("the page opens once its own flow waits", () => {
    const waiting = { ...idleAuth, phase: "waiting", flowId: "f1", url: "https://x" };
    expect(settleAuthorizationPage(waiting, "f2")).toBe(undefined);
    expect(settleAuthorizationPage(waiting, "f1")).toBe("https://x");
    expect(settleAuthorizationPage({ ...waiting, phase: "cancelled" }, "f1")).toBe(null);
  });

  it("the picker defaults to the first saved profile", () => {
    expect(pickerSelection([{ id: "chatgpt" }, { id: "chatgpt-profile:a" }], null)).toBe(
      "chatgpt-profile:a",
    );
    expect(pickerSelection([{ id: "chatgpt" }], null)).toBe("chatgpt-change-account");
  });
});
