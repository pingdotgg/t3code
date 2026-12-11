import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "@t3tools/client-runtime/rpc";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createEnvironmentCommand } from "@t3tools/client-runtime/state/runtime";
import {
  DesktopTailscalePeer,
  TAILSCALE_PAIRING_WINDOW_MS,
  TAILSCALE_PAIRING_PREFIX,
  type AuthTailscalePairingInput,
  type AuthTailscalePairingResult,
  type DesktopBridge,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "./runtime";

const sameDesktop = Schema.toEquivalence(DesktopTailscalePeer);
const peerIdentity = (peer: DesktopTailscalePeer) =>
  JSON.stringify([peer.nodeId, peer.url, peer.environmentId]);

class DesktopPairingError extends Schema.TaggedError<DesktopPairingError>()(
  "DesktopPairingError",
  {},
) {}

const update = (payload: AuthTailscalePairingInput) =>
  executeConnectedEnvironmentHttpRequest({
    group: "auth",
    method: "POST",
    url: (urls) => urls.tailscalePairing(),
    timeoutMs: 12_000,
    request: ({ client, headers }) => client.tailscalePairing({ headers, payload }),
  });

export const updatePhonePairing = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:connection:pair-tailscale-phone",
  execute: update,
});

interface DesktopPair {
  readonly self: DesktopTailscalePeer;
  readonly peer: DesktopTailscalePeer;
  readonly bridge: Pick<DesktopBridge, "discoverTailscalePeers">;
}

const directOnly = {
  redirect: "error",
  credentials: "omit",
  cache: "no-store",
} satisfies RequestInit;

// Both desktops do this independently. Each approves only the key it reads
// from the other desktop's HTTPS origin, never one supplied by an incoming request.
const pairDesktops = Effect.fn("web.pairDesktops")(function* ({ self, peer, bridge }: DesktopPair) {
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const thumbprint = yield* signer.thumbprint;
  const digest = yield* Digest.Digest;
  const identities = [peerIdentity(self), peerIdentity(peer)].sort();
  const pairId = Base64Url.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(identities.join("\n"))),
  );
  const attempt = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const pair = { pairId, attempt };
  const client = yield* makeEnvironmentHttpApiGroupClient(peer.url, "auth");
  const url = makeEnvironmentHttpApiUrlBuilder(peer.url).auth.checkTailscalePairing();
  const check = Effect.gen(function* () {
    const dpop = yield* signer.createProof({ method: "POST", url, accessToken: pairId });
    return yield* executeEnvironmentHttpRequest(
      url,
      6_000,
      client.checkTailscalePairing({ headers: { dpop }, payload: pair }),
    ).pipe(Effect.provideService(FetchHttpClient.RequestInit, directOnly));
  });
  const exchange = Effect.gen(function* () {
    if (
      (yield* update({ ...pair, action: "start", thumbprint, tailscaleUrl: self.url })) !== true
    ) {
      return yield* new DesktopPairingError();
    }
    let approved: Omit<NonNullable<AuthTailscalePairingResult>, "approved"> | null = null;
    while (true) {
      const match = yield* check;
      if (match && approved === null) {
        const current = yield* Effect.tryPromise({
          try: () => bridge.discoverTailscalePeers(peer),
          catch: () => new DesktopPairingError(),
        });
        if (
          !sameDesktop(self, current.self) ||
          !current.peers.some((found) => sameDesktop(found, peer))
        ) {
          return yield* new DesktopPairingError();
        }
        approved = { attempt: match.attempt, thumbprint: match.thumbprint };
        if (
          (yield* update({
            ...pair,
            action: "approve",
            peer: approved,
            label: new URL(peer.url).host,
          })) !== true
        ) {
          return yield* new DesktopPairingError();
        }
      }
      if (
        approved &&
        (match?.attempt !== approved.attempt || match.thumbprint !== approved.thumbprint)
      ) {
        return yield* new DesktopPairingError();
      }
      if (match?.approved) {
        const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
        return yield* onboarding
          .registerPairing({
            host: peer.url,
            pairingCode: TAILSCALE_PAIRING_PREFIX + match.attempt,
            linkEnvironmentId: peer.environmentId,
            requireProofKey: true,
          })
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, directOnly));
      }
      yield* Effect.sleep("2 seconds");
    }
  });
  // On success the peer may still need to collect our one-use grant. Leave it
  // available only to that key for the rest of the original five-minute window.
  return yield* exchange.pipe(
    Effect.timeout(TAILSCALE_PAIRING_WINDOW_MS),
    Effect.onError(() => update({ ...pair, action: "cancel" }).pipe(Effect.ignore)),
  );
});

export const pairTailscaleDesktop = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:connection:pair-tailscale-desktop",
  execute: pairDesktops,
});
