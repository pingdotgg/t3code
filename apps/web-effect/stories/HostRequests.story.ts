import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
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
import { DESKTOP_WINDOW } from "../testkit/FakeDesktop.ts";
import { clerkTokenOf } from "../testkit/FakeClerk.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { makePlayApp, PlayRelay } from "../testkit/PlayApp.ts";

// apps/web's DesktopHostRequestNotice: on the desktop, signed in to T3 Connect, a machine asking
// to join the account shows a toast whose Review opens a dialog to add or reject it.

const ACCOUNT = "user_owner";
const publicKey =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAq3s1zGJ0b8kQ2l7XxZ3w9aYB0rS0dU1y5n7w2vQ6xM0=\n-----END PUBLIC KEY-----";
const buildBox: RelayHostRequest = {
  requestId: "hr_0123456789abcdefgh",
  status: "pending",
  environmentId: EnvironmentId.make("env-build-box"),
  environmentPublicKey: publicKey,
  hostKeyThumbprint: hostKeyThumbprint(publicKey) ?? "",
  managedTunnelsEnabled: true,
  reported: { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" },
  observed: { country: "DE", city: "Berlin", asOrganization: "Hetzner" },
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:15:00.000Z",
  decidedAt: null,
};

const joinToast = Locator.text("Add machine to T3 Connect?", { exact: false });
// TestHost runs no transitions, so a closed toast stays in its exit.
const closing = Locator.attr("data-ending-style", "");
const reviewDialog = HtmlLocator.role("alertdialog", { name: "Add machine to T3 Connect?" });

const signedInDesktop = (enabled = true) =>
  Layer.mergeAll(
    makePlayApp({
      connectAccountId: ACCOUNT,
      desktop: {
        ...DESKTOP_WINDOW,
        getClientSettings: async () => ({
          ...DEFAULT_CLIENT_SETTINGS,
          hostRequestNotificationsEnabled: enabled,
        }),
      },
    }),
    TestGlobalEvents.layer,
  );

/** The app mounted with `buildBox` waiting to join, its toast showing. */
const toastShown = Effect.gen(function* () {
  const relay = yield* PlayRelay;
  relay.hostRequests.set(buildBox.requestId, buildBox);
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.expect(joinToast).toExist();
  yield* play.expect(Locator.text("Reported name · build-box", { exact: false })).toExist();
  return { play, relay };
});

it.effect(
  "a machine asking to join shows a toast, and Add machine in its review approves its key, as apps/web",
  () =>
    Effect.gen(function* () {
      const { play, relay } = yield* toastShown;
      yield* play.click(HtmlLocator.role("button", { name: "Review" }));
      yield* play.expect(reviewDialog).toExist();
      yield* play
        .expect(Locator.text("Add it only if the machine shows this code.", { exact: false }))
        .toExist();

      yield* play.click(
        Locator.inside(reviewDialog, HtmlLocator.role("button", { name: "Add machine" })),
      );
      yield* play.expect(reviewDialog).toBeAbsent();
      assert.deepStrictEqual(relay.hostRequestDecisions, [
        {
          decision: "approve",
          requestId: buildBox.requestId,
          hostKeyThumbprint: buildBox.hostKeyThumbprint,
          authorization: `Bearer ${clerkTokenOf(ACCOUNT)}`,
        },
      ]);
      // The review took the toast's place, and an approved request asks nothing more.
      yield* play.expect(closing).toHaveCount(1);
    }).pipe(Effect.provide(signedInDesktop())),
);

it.effect("Reject in a join request's review rejects it and closes its toast, as apps/web", () =>
  Effect.gen(function* () {
    const { play, relay } = yield* toastShown;
    yield* play.click(HtmlLocator.role("button", { name: "Review" }));
    yield* play.click(Locator.inside(reviewDialog, HtmlLocator.role("button", { name: "Reject" })));
    yield* play.expect(reviewDialog).toBeAbsent();
    assert.deepStrictEqual(relay.hostRequestDecisions, [
      {
        decision: "reject",
        requestId: buildBox.requestId,
        authorization: `Bearer ${clerkTokenOf(ACCOUNT)}`,
      },
    ]);
    yield* play.expect(closing).toHaveCount(1);
  }).pipe(Effect.provide(signedInDesktop())),
);

it.effect(
  "a dismissed join-request toast mutes the account's requests for a day, as apps/web",
  () =>
    Effect.gen(function* () {
      const { play, relay } = yield* toastShown;
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss notification" }));
      yield* play.expect(closing).toHaveCount(1);
      assert.deepStrictEqual(relay.hostRequestDecisions, []);
      const { local } = yield* storedLocally;
      assert.strictEqual(
        local?.[`t3code:host-request-mute-until:${ACCOUNT}`],
        String(Date.parse("2026-01-02T00:00:00.000Z")),
      );
    }).pipe(Effect.provide(signedInDesktop())),
);

it.effect("with join-request notifications off, a machine asking to join shows no toast", () =>
  Effect.gen(function* () {
    const relay = yield* PlayRelay;
    relay.hostRequests.set(buildBox.requestId, buildBox);
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("codething-mvp", { exact: false })).toExist();
    yield* play.expect(joinToast).toBeAbsent();
  }).pipe(Effect.provide(signedInDesktop(false))),
);
