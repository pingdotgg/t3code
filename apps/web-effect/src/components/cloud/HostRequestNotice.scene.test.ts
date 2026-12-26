import { verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as Component from "effect/ui/Component";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { AppClock } from "../../lib/appClock.ts";
import { DesktopWindow } from "../../lib/desktop.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import { Toast } from "../../ui/index.ts";
import { HostRequestNotice, HostRequestNoticeMessage as Msg } from "./HostRequestNotice.ts";
import { DecideHostRequest } from "./t3ConnectCommands.ts";

const publicKey =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAq3s1zGJ0b8kQ2l7XxZ3w9aYB0rS0dU1y5n7w2vQ6xM0=\n-----END PUBLIC KEY-----";
const request: RelayHostRequest = {
  requestId: "hr_0123456789abcdefgh",
  status: "pending",
  environmentId: EnvironmentId.make("env-build-box"),
  environmentPublicKey: publicKey,
  hostKeyThumbprint: hostKeyThumbprint(publicKey) ?? "",
  managedTunnelsEnabled: true,
  reported: { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" },
  observed: { country: "DE", city: "Berlin", asOrganization: "Hetzner" },
  createdAt: "2026-12-07T10:00:00.000Z",
  lastSeenAt: "2026-12-07T10:00:00.000Z",
  expiresAt: "2026-12-07T10:15:00.000Z",
  decidedAt: null,
};
const NOW = "2026-12-07T10:05:00.000Z";
const DAY_LATER = Date.parse(NOW) + 24 * 60 * 60_000;
const toastId = `t3-connect-host-request:${request.requestId}`;
const joinToast = Toast.add({
  id: toastId,
  variant: "info",
  title: "Add machine to T3 Connect?",
  description: "Reported name · build-box",
  timeout: 0,
});
const muteSaved = { key: "t3code:host-request-mute-until:account-1", value: String(DAY_LATER) };

/** The desktop, signed in with notifications on, and `request` waiting to join. */
const signedIn = Effect.gen(function* () {
  const s = yield* HtmlScene.make(HostRequestNotice, {});
  s.shared(I18n, { locale: "en" })
    .shared(AppClock, NOW)
    .shared(DesktopWindow, true)
    .subscription(
      "host-request-account",
      Msg.ReceivedAccount({ accountId: "account-1", mutedUntil: 0 }),
    )
    .subscription("host-request-setting", Msg.ReceivedEnabled({ enabled: true }))
    .loaded("requests", [request])
    .sent(Toast.Owner, joinToast);
  return s;
});

describe("T3 Connect join requests on the desktop, as apps/web (#61647)", () => {
  it.effect(
    "a request shows one toast whose Review opens the dialog, and Add machine adds it",
    () =>
      Effect.gen(function* () {
        const s = yield* signedIn;
        s.subscription("host-request-toast", Msg.PressedReview())
          .sent(Toast.Owner, Toast.close(toastId))
          // A review polls more often, which reads the list again.
          .loaded("requests", [request])
          .expect(Locator.text(verifiedHostRequestCode(request) ?? "", { exact: false }))
          .toExist()
          .expect(Locator.text("Seen from Berlin, DE · Hetzner", { exact: false }))
          .toExist()
          .click(HtmlLocator.role("button", { name: "Add machine" }))
          .expectExact(DecideHostRequest);
        assert.deepStrictEqual(s.pending[0]?.command.args, { request, decision: "approve" });
        s.resolve(DecideHostRequest, undefined)
          .loaded("requests", [request])
          .expect(HtmlLocator.role("button", { name: "Add machine" }))
          .toBeAbsent()
          // An added machine's request is not noticed again while the relay still lists it.
          .expectNone();
      }),
  );

  it.effect("dismissing the toast or Not now quiets new requests for a day", () =>
    Effect.gen(function* () {
      const s = yield* signedIn;
      s.subscription("host-request-toast", Msg.DismissedToast()).expectExact(PersistStoredValue);
      assert.deepStrictEqual(s.pending[0]?.command.args, muteSaved);
      s.resolve(PersistStoredValue, Component.noop)
        .loaded("requests", [request, { ...request, requestId: "hr_later", createdAt: NOW }])
        .expectNone();
    }),
  );

  it.effect("off in Settings, no toast shows", () =>
    Effect.gen(function* () {
      const s = yield* signedIn;
      s.subscription("host-request-setting", Msg.ReceivedEnabled({ enabled: false })).sent(
        Toast.Owner,
        Toast.close(toastId),
      );
    }),
  );
});
