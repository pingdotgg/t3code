import { TAILSCALE_PAIRING_PREFIX, TAILSCALE_PAIRING_WINDOW_MS } from "@t3tools/contracts";
import { phoneVerificationCode, type PhoneInvite } from "@t3tools/shared/tailscalePhone";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "../rpc/http.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { ConnectionOnboarding } from "./onboarding.ts";

export interface PhonePairingProgress {
  readonly code?: string;
  readonly paired: ReadonlySet<string>;
}
export interface PhonePairingInput {
  readonly invite: PhoneInvite;
  readonly progress: (state: PhonePairingProgress) => void;
}

export const connectPhone = Effect.fn("connection.connectPhone")(
  function* ({ invite, progress }: PhonePairingInput) {
    const signer = yield* ManagedRelayDpopSigner;
    const onboarding = yield* ConnectionOnboarding;
    const thumbprint = yield* signer.thumbprint;
    const attempt = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const remaining = Math.min(
      invite.expires - (yield* Clock.currentTimeMillis),
      TAILSCALE_PAIRING_WINDOW_MS,
    );
    if (remaining <= 0) return yield* Effect.fail("expired");
    const paired = new Set<string>();
    const code = phoneVerificationCode(invite, { thumbprint, attempt });

    const request = Effect.fn("connection.requestPhonePairing")(function* ({
      url,
      environmentId,
      pairId,
    }: PhoneInvite["hosts"][number]) {
      const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl: url });
      if (
        descriptor.environmentId !== environmentId ||
        orchestrationProtocolCompatibilityError(descriptor) ||
        !descriptor.capabilities.tailscalePhonePairing ||
        !descriptor.capabilities.accessTokenRenewal
      ) {
        return yield* Effect.fail("unavailable");
      }
      const client = yield* makeEnvironmentHttpApiGroupClient(url, "auth");
      const endpoint = makeEnvironmentHttpApiUrlBuilder(url).auth.checkTailscalePairing();
      const check = Effect.gen(function* () {
        const dpop = yield* signer.createProof({
          method: "POST",
          url: endpoint,
          accessToken: pairId + "." + attempt,
        });
        const match = yield* executeEnvironmentHttpRequest(
          endpoint,
          8_000,
          client.checkTailscalePairing({
            headers: { dpop },
            payload: { pairId, attempt, phone: true },
          }),
        );
        if (!match || match.thumbprint !== thumbprint) return yield* Effect.fail("unavailable");
        return match;
      });
      const first = yield* check;
      return Effect.gen(function* () {
        let match = first;
        while (!match.approved) {
          yield* Effect.sleep("2 seconds");
          match = yield* check;
        }
        yield* onboarding.registerPairing({
          host: url,
          pairingCode: TAILSCALE_PAIRING_PREFIX + match.attempt,
          linkEnvironmentId: environmentId,
          requireProofKey: true,
        });
        paired.add(url);
        progress({ code, paired: new Set(paired) });
      });
    });

    return yield* Effect.gen(function* () {
      // Show the matching code only after every host has accepted this exact phone's request.
      const waiting = yield* Effect.forEach(invite.hosts, request, { concurrency: "unbounded" });
      progress({ code, paired: new Set(paired) });
      yield* Effect.forEach(waiting, (wait) => Effect.ignore(wait), {
        concurrency: "unbounded",
        discard: true,
      });
    }).pipe(Effect.timeout(remaining));
  },
  Effect.provideService(FetchHttpClient.RequestInit, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  }),
);
