import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import { CloudEnvironmentLinkError } from "@t3tools/client-runtime/cloud-link";
import { CloudEnvironmentConnectRows } from "./components/cloud/CloudEnvironmentConnectList.ts";
import { ConnectOnboardingDialog } from "./components/cloud/ConnectOnboardingDialog.ts";
import { I18n } from "./i18n/I18n.ts";
import * as CloudAuth from "./services/CloudAuth.ts";
import * as T3Connect from "./services/T3Connect.ts";
import { Toast } from "./ui/index.ts";
import { serverConfig } from "../testkit/fixtures/ServerConfig.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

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

// This session may manage the relay, so the wizard starts on the publish step. It lists no
// published machines, so no cloud session is needed.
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
      refreshDiscovery: Effect.void,
    }),
  ),
);

/** The page over a server that lets new devices in without approval. */
const approvalOff = makePlayApp({
  primary: {
    serverConfig: {
      settings: serverConfig({ settings: { requireConnectDeviceApproval: false } }).settings,
    },
  },
});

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
      const title = Locator.text("Set up T3 Connect", { exact: false });
      const signIn = (accountId: string) => SubscriptionRef.set(auth, signedIn(accountId));

      yield* signIn("user_1");
      yield* play.expect(title).toExist();
      yield* play.expect(Locator.text("Publish agent activity", { exact: false })).toExist();
      yield* play
        .expect(Locator.text("Require approval for new devices", { exact: false }))
        .toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Not now" }));
      yield* play.expect(Locator.text("Publish agent activity", { exact: false })).toBeAbsent();
      yield* play.click(HtmlLocator.role("checkbox", { name: "Don't show this again" }));
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      yield* play.expect(title).toBeAbsent();
      const { local } = yield* storedLocally;
      assert.deepStrictEqual(
        JSON.parse(local?.["t3code:connect-onboarding-opt-out:v1"] ?? "null"),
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
        Layer.merge(cloudAuthFrom(auth), RelayManager).pipe(Layer.provideMerge(approvalOff)),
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
              ? Effect.fail(CloudEnvironmentLinkError.of([msg("The relay did not answer.")]))
              : connect.linkState(environmentId),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Hosted, {});
      yield* SubscriptionRef.set(auth, signedIn("user_1"));
      yield* play.expect(Locator.text("Set up T3 Connect", { exact: false })).toExist();
      yield* play.expect(Locator.text("The relay did not answer.", { exact: false })).toBeAbsent();
      yield* play.expect(Locator.text("Publish agent activity", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        Layer.merge(cloudAuthFrom(auth), FlakyLink.pipe(Layer.provide(RelayManager))).pipe(
          Layer.provideMerge(approvalOff),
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
    }).pipe(Effect.provide(SlowDiscovery.pipe(Layer.provideMerge(makePlayApp()))));
  }),
);
