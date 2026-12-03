import { Html } from "effect/ui/html";
import type { ServerConfig as ServerConfigValue } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ConnectOnboardingDialog } from "./components/cloud/ConnectOnboardingDialog.ts";
import { I18n } from "./i18n/I18n.ts";
import * as CloudAuth from "./services/CloudAuth.ts";
import * as T3Connect from "./services/T3Connect.ts";
import { Toast } from "./ui/index.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as layersFixtures from "./services/layers.test-fixtures.ts";

const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };

const FakeHtmlHost = Layer.succeed(Html.Host, {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => rect,
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
});

// The opt-out lives in localStorage, which node tests lack.
const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("window", {
    location: new URL("http://localhost/"),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const SIGNED_OUT: CloudAuth.CloudAuthState = { status: "signed-out", account: null };
const signedIn = (accountId: string): CloudAuth.CloudAuthState => ({
  status: "signed-in",
  account: { accountId, name: null, email: null, imageUrl: null },
});

const cloudAuthFrom = (state: SubscriptionRef.SubscriptionRef<CloudAuth.CloudAuthState>) =>
  Layer.effect(
    CloudAuth.CloudAuth,
    Effect.map(Effect.service(CloudAuth.CloudAuth), (disabled) =>
      CloudAuth.CloudAuth.of({
        ...disabled,
        enabled: true,
        state: SubscriptionRef.changes(state),
      }),
    ),
  ).pipe(Layer.provide(CloudAuth.layerDisabled));

// This session may manage the relay, so the wizard starts on the publish step.
const RelayManager = Layer.effect(
  T3Connect.T3Connect,
  Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
    T3Connect.T3Connect.of({
      ...connect,
      access: () =>
        Effect.succeed({
          canReadRelay: true,
          canWriteRelay: true,
          canConfigureRelay: true,
          canManageAccess: true,
          managedPolicy: null,
        }),
      linkState: () =>
        Effect.succeed({
          linked: false,
          cloudUserId: null,
          relayUrl: null,
          relayIssuer: null,
          publishAgentActivity: false,
        }),
      discovery: Stream.never,
    }),
  ),
).pipe(Layer.provide(T3Connect.layerUnavailable));

const approvalOff = ServerConfigFixtures.makeMemory({
  settings: { requireConnectDeviceApproval: false },
} as unknown as ServerConfigValue);

const Hosted = Html.component({
  name: "HostedConnectOnboarding",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [ConnectOnboardingDialog(h, { props: {} })] }),
    }),
});

it.effect("opens after a fresh sign-in and stays closed once dismissed for good", () =>
  Effect.gen(function* () {
    const auth = yield* SubscriptionRef.make(SIGNED_OUT);
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Hosted, {});
      const title = Locator.text("Set up T3 Connect");
      const signIn = (accountId: string) => SubscriptionRef.set(auth, signedIn(accountId));

      yield* signIn("user_1");
      yield* play.expect(title).toExist();
      yield* play.expect(Locator.text("Publish agent activity")).toExist();
      yield* play.expect(Locator.text("Require approval for new devices")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Not now", hidden: true }));
      yield* play.expect(Locator.text("Publish agent activity")).toBeAbsent();
      yield* play.click(
        HtmlLocator.role("checkbox", { name: "Don't show this again", hidden: true }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Done", hidden: true }));
      yield* play.expect(title).toBeAbsent();
      assert.deepStrictEqual(
        JSON.parse(storage.get("t3code:connect-onboarding-opt-out:v1") ?? "null"),
        { optOutAccounts: ["user_1"] },
      );

      yield* SubscriptionRef.set(auth, SIGNED_OUT);
      yield* signIn("user_1");
      yield* play.expect(title).toBeAbsent();

      // The opt-out is per account.
      yield* SubscriptionRef.set(auth, SIGNED_OUT);
      yield* signIn("user_2");
      yield* play.expect(title).toExist();
    }).pipe(Effect.provide(Layer.mergeAll(cloudAuthFrom(auth), RelayManager, approvalOff)));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(layersFixtures.layerMemory, FakeHtmlHost).pipe(
        Layer.provideMerge(TestHost.layer()),
      ),
    ),
  ),
);
