import {
  AuthStandardClientScopes,
  TAILSCALE_PAIRING_WINDOW_MS,
  type AuthSessionId,
  type AuthTailscalePairingInput,
  type AuthTailscalePairingCheck,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { HttpServerRequest } from "effect/http";

import type { ServerConfig } from "../config.ts";
import type { DirectEndpoints } from "../environment/DirectEndpoints.ts";
import type { EnvironmentAuth } from "./EnvironmentAuth.ts";
import { checkRequestDpopProof } from "./dpop.ts";

interface Invitation {
  readonly sessionId: AuthSessionId;
  readonly attempt: string;
  readonly thumbprint?: string;
  readonly phone?: { readonly attempt: string; readonly thumbprint: string };
  readonly tailscaleUrl: string;
  readonly expires: number;
  readonly grant?: { readonly id: string; readonly attempt: string; readonly thumbprint: string };
}

// A paired session opens the invitation. A phone can present one key to it,
// but only the session that opened it can approve that exact key. No codes live here.
export const makeDesktopPairing = Effect.fn("DesktopPairing.make")(function* (
  auth: EnvironmentAuth["Service"],
  endpoints: DirectEndpoints["Service"],
  config: Pick<ServerConfig["Service"], "mode" | "tailscaleServeEnabled">,
) {
  const invitations = new Map<string, Invitation>();
  const lock = yield* Semaphore.make(1);

  const update = Effect.fn("DesktopPairing.update")(function* (
    sessionId: AuthSessionId,
    input: AuthTailscalePairingInput,
  ) {
    const { pairId, attempt } = input;
    const now = yield* Clock.currentTimeMillis;
    for (const [id, invitation] of invitations) {
      if (invitation.expires <= now) invitations.delete(id);
    }
    const current = invitations.get(pairId);
    if (input.action === "start" || input.action === "phone") {
      if (
        (config.mode !== "desktop" && input.action === "start") ||
        !input.tailscaleUrl.startsWith("https://") ||
        (!current && invitations.size >= 48)
      )
        return false;
      if (current?.attempt === attempt) {
        if (current.sessionId !== sessionId || current.tailscaleUrl !== input.tailscaleUrl)
          return false;
        if (input.action === "phone") return !current.thumbprint;
        return current.thumbprint === input.thumbprint;
      }
      // A phone invitation has a random ID. It can never replace another session's invitation.
      if (current && (input.action === "phone" || !current.thumbprint)) return false;
      if (current?.grant) yield* auth.revokePairingLink(current.grant.id);
      invitations.set(pairId, {
        sessionId,
        attempt,
        ...(input.action === "start" ? { thumbprint: input.thumbprint } : {}),
        tailscaleUrl: input.tailscaleUrl,
        expires: now + TAILSCALE_PAIRING_WINDOW_MS,
      });
      return true;
    }
    if (!current || current.attempt !== attempt || current.sessionId !== sessionId) return false;
    if (input.action === "cancel") {
      invitations.delete(pairId);
      if (current.grant) yield* auth.revokePairingLink(current.grant.id);
      return true;
    }
    if (input.action === "phone-status") return !current.thumbprint && (current.phone ?? true);
    const { peer } = input;
    if (input.action === "approve-phone") {
      if (
        !current.phone ||
        current.phone.thumbprint !== peer.thumbprint ||
        current.phone.attempt !== peer.attempt
      )
        return false;
    } else if (!current.thumbprint) return false;
    if (current.grant)
      return current.grant.thumbprint === peer.thumbprint && current.grant.attempt === peer.attempt;
    if (peer.thumbprint === current.thumbprint || peer.attempt === attempt) return false;
    // In WSL-only mode Windows verifies the Serve mapping in the desktop bridge.
    if (config.tailscaleServeEnabled && !(yield* endpoints.canPairOverServe(current.tailscaleUrl)))
      return false;
    const remaining = current.expires - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return false;
    const issued = yield* auth.createPairingLink({
      proofKeyThumbprint: peer.thumbprint,
      scopes: AuthStandardClientScopes,
      label: input.action === "approve-phone" ? "T3 Code Mobile" : input.label,
      ttl: Duration.millis(remaining),
    });
    invitations.set(pairId, { ...current, grant: { id: issued.id, ...peer } });
    return true;
  }, lock.withPermit);

  const check = Effect.fn("DesktopPairing.check")(function* (
    { pairId, attempt, phone }: typeof AuthTailscalePairingCheck.Type,
    origin: string,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const existing = invitations.get(pairId);
    if (
      !existing ||
      (phone === true) !== (existing.thumbprint === undefined) ||
      existing.tailscaleUrl !== origin + "/" ||
      existing.expires <= (yield* Clock.currentTimeMillis)
    )
      return null;
    // Like the token endpoint, do not persist replay markers for untrusted keys.
    // The grant itself is single-use and requires a fresh proof at /oauth/token.
    const proof = yield* checkRequestDpopProof({
      request,
      expectedAccessToken: phone ? pairId + "." + attempt : pairId,
    });
    // Approval may have completed while the proof was being verified.
    const current = invitations.get(pairId);
    if (
      !current ||
      current.attempt !== existing.attempt ||
      current.sessionId !== existing.sessionId ||
      current.tailscaleUrl !== existing.tailscaleUrl ||
      current.thumbprint !== existing.thumbprint ||
      current.expires !== existing.expires
    )
      return null;
    const { grant } = current;
    const claimant = current.phone ?? grant;
    if (claimant && (claimant.attempt !== attempt || claimant.thumbprint !== proof.thumbprint))
      return null;
    if (phone && !grant) {
      if (!current.phone)
        invitations.set(pairId, { ...current, phone: { thumbprint: proof.thumbprint, attempt } });
      return { attempt, thumbprint: proof.thumbprint, approved: false };
    }
    return {
      attempt: current.attempt,
      thumbprint: current.thumbprint ?? proof.thumbprint,
      approved: grant !== undefined,
    };
  });
  // Resolve the public attempt only inside the token exchange. The existing
  // one-time grant store still checks expiry, revocation, key and scopes atomically.
  const resolve = Effect.fn("DesktopPairing.resolve")(function* (
    attempt: string,
    origin: string,
    thumbprint: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const invitation of invitations.values()) {
      if (
        invitation.attempt === attempt &&
        invitation.tailscaleUrl === origin + "/" &&
        invitation.expires > now &&
        invitation.grant?.thumbprint === thumbprint
      ) {
        return yield* auth.readBoundCredential(invitation.grant.id, thumbprint);
      }
    }
  });
  return { update, check, resolve };
});
