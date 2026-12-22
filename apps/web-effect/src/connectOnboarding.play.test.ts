import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import { CloudLinkError } from "./cloud/linkEnvironment.ts";
import { CloudEnvironmentConnectRows } from "./components/cloud/CloudEnvironmentConnectList.ts";
import { ConnectOnboardingDialog } from "./components/cloud/ConnectOnboardingDialog.ts";
import { I18n } from "./i18n/I18n.ts";
import * as CloudAuth from "./services/CloudAuth.ts";
import * as T3Connect from "./services/T3Connect.ts";
import { Toast } from "./ui/index.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import { serverConfig } from "../testkit/fixtures/ServerConfig.ts";
import * as layersFixtures from "./services/layers.test-fixtures.ts";

// The opt-out is read from `window.localStorage` directly, so this test gives it one, for its
// own scope only.
const browserStorage = Effect.acquireRelease(
  Effect.sync(() => {
    const storage = new Map<string, string>();
    Reflect.set(globalThis, "window", {
      location: new URL("http://localhost/"),
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
      },
    });
    return storage;
  }),
  () => Effect.sync(() => Reflect.deleteProperty(globalThis, "window")),
);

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
  );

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
);

const approvalOff = ServerConfigFixtures.makeMemory(
  serverConfig({ settings: { requireConnectDeviceApproval: false } }),
);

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
    const storage = yield* browserStorage;
    const auth = yield* SubscriptionRef.make(SIGNED_OUT);
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Hosted, {});
      const title = Locator.text("Set up T3 Connect");
      const signIn = (accountId: string) => SubscriptionRef.set(auth, signedIn(accountId));

      yield* signIn("user_1");
      yield* play.expect(title).toExist();
      yield* play.expect(Locator.text("Publish agent activity")).toExist();
      yield* play.expect(Locator.text("Require approval for new devices")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Not now" }));
      yield* play.expect(Locator.text("Publish agent activity")).toBeAbsent();
      yield* play.click(HtmlLocator.role("checkbox", { name: "Don't show this again" }));
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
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
    }).pipe(
      Effect.provide(
        layersFixtures.makeTestWith(
          {},
          Layer.mergeAll(cloudAuthFrom(auth), RelayManager, approvalOff),
        ),
      ),
    );
  }),
);

it.effect("a link state the sign-in could not read is read again, and its error clears", () =>
  Effect.gen(function* () {
    const auth = yield* SubscriptionRef.make(SIGNED_OUT);
    let reads = 0;
    // The sign-in's own read fails; the wizard's live read succeeds.
    const FlakyLink = Layer.effect(
      T3Connect.T3Connect,
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        T3Connect.T3Connect.of({
          ...connect,
          linkState: (environmentId) =>
            (reads += 1) === 1
              ? Effect.fail(CloudLinkError.of([msg("The relay did not answer.")]))
              : connect.linkState(environmentId),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Hosted, {});
      yield* SubscriptionRef.set(auth, signedIn("user_1"));
      yield* play.expect(Locator.text("Set up T3 Connect")).toExist();
      yield* play.expect(Locator.text("The relay did not answer.")).toBeAbsent();
      yield* play.expect(Locator.text("Publish agent activity")).toExist();
    }).pipe(
      Effect.provide(
        layersFixtures.makeTestWith(
          {},
          Layer.mergeAll(
            cloudAuthFrom(auth),
            FlakyLink.pipe(Layer.provide(RelayManager)),
            approvalOff,
          ),
        ),
      ),
    );
  }),
);

it.effect("Connect devices waits for the first list before saying none are published", () =>
  Effect.gen(function* () {
    const listed = yield* Deferred.make<void>();
    const SlowDiscovery = Layer.effect(
      T3Connect.T3Connect,
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        T3Connect.T3Connect.of({ ...connect, refreshDiscovery: Deferred.await(listed) }),
      ),
    );
    const Rows = Html.component({
      name: "HostedConnectRows",
      props: Schema.Struct({}),
      model: Schema.Null,
      message: Schema.Never,
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        I18n(h, {
          props: {},
          view: () =>
            Toast.Provider(h, {
              children: [
                CloudEnvironmentConnectRows(h, {
                  props: {
                    showSavedEnvironments: true,
                    empty: "onboarding",
                    refreshWhileEmpty: true,
                  },
                }),
              ],
            }),
        }),
    });
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Rows, {});
      const none = Locator.text("No other environments are published", { exact: false });
      yield* play.expect(Locator.attr("data-slot", "skeleton")).toExist();
      yield* play.expect(none).toBeAbsent();
      yield* Deferred.succeed(listed, undefined);
      yield* play.expect(none).toExist();
    }).pipe(Effect.provide(layersFixtures.makeTestWith({}, SlowDiscovery)));
  }),
);
