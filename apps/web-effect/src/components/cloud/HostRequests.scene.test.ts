import { verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { HostRequests } from "./HostRequests.ts";
import { DecideHostRequest } from "./t3ConnectCommands.ts";
import { AppClock } from "../../lib/appClock.ts";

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

const addMachine = HtmlLocator.role("button", { name: "Add machine" });

describe("Machines waiting to join, as apps/web (#49448)", () => {
  it.effect("shows the code the client computes and adds the machine for that key", () =>
    Effect.gen(function* () {
      const code = verifiedHostRequestCode(request);
      assert.isNotNull(code);
      const s = yield* HtmlScene.make(HostRequests, { accountId: "account-1" });
      s.shared(I18n, { locale: "en" })
        .shared(AppClock, "2026-12-07T10:05:00.000Z")
        .loaded("requests", [request])
        .expect(Locator.text("Machines waiting to join", { exact: false }))
        .toExist()
        // The request's age is told from the app's clock.
        .expect(Locator.text("Requested 5m ago", { exact: false }))
        .toExist()
        .expect(Locator.text(code ?? "", { exact: false }))
        .toExist()
        .expect(Locator.text("Seen from Berlin, DE · Hetzner", { exact: false }))
        .toExist()
        .click(addMachine)
        .expectExact(DecideHostRequest);
      assert.deepStrictEqual(s.pending[0]?.command.args, { request, decision: "approve" });
      s.resolve(DecideHostRequest, undefined);
    }),
  );

  it.effect("offers only Reject when the key does not match its thumbprint", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostRequests, { accountId: "account-1" });
      s.shared(I18n, { locale: "en" })
        .shared(AppClock, "2026-12-07T10:05:00.000Z")
        .loaded("requests", [{ ...request, hostKeyThumbprint: "not-the-key" }])
        .expect(Locator.text("This request's key does not match. Reject it.", { exact: false }))
        .toExist()
        .expect(addMachine)
        .toBeAbsent();
    }),
  );
});
