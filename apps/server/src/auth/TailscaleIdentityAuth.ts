/**
 * Loopback-only Tailscale Serve sign-in for shared Hub servers (docs/internals/27_shared-factory-server.md).
 * Rejects non-loopback peers and Team Relay proxied requests so identity headers cannot be spoofed.
 */
import {
  TailscaleConnectRequest,
  type TailscaleConnectResponse,
} from "@t3tools/contracts/teamRelayTunnel";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SharedUserSubscriptionService from "../provider/SharedUserSubscriptionService.ts";
import { normalizeUserEmail, userSubjectForEmail } from "../provider/sharedUserIdentity.ts";
import * as ServerSettings from "../serverSettings.ts";

export class TailscaleIdentityRefusedError extends Schema.TaggedError<TailscaleIdentityRefusedError>()(
  "TailscaleIdentityRefusedError",
  {
    reason: Schema.Literals([
      "disabled",
      "not-loopback",
      "proxied",
      "missing-identity",
      "not-allowed",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Direct Tailscale sign-in is turned off on this server.";
      case "not-loopback":
      case "proxied":
        return "Tailscale identity headers are accepted only directly from local Tailscale Serve.";
      case "missing-identity":
        return "Tailscale did not attach a verified user identity to this request.";
      case "not-allowed":
        return "Your Tailscale account is not authorized for this shared server.";
    }
  }
}

export class TailscaleIdentityRequestError extends Schema.TaggedError<TailscaleIdentityRequestError>()(
  "TailscaleIdentityRequestError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The Tailscale sign-in request was not understood.";
  }
}

export class TailscaleIdentityInternalError extends Schema.TaggedError<TailscaleIdentityInternalError>()(
  "TailscaleIdentityInternalError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "This server could not finish Tailscale sign-in.";
  }
}

export type TailscaleIdentityError =
  | TailscaleIdentityRefusedError
  | TailscaleIdentityRequestError
  | TailscaleIdentityInternalError
  | ManagedLimits.ManagedPolicyRefusedError
  | EnvironmentAuth.ServerAuthInternalError;

export class TailscaleIdentityAuth extends Context.Service<
  TailscaleIdentityAuth,
  {
    readonly connect: (input: {
      readonly remoteAddress: string | undefined;
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly body: Uint8Array;
    }) => Effect.Effect<TailscaleConnectResponse, TailscaleIdentityError>;
  }
>()("t3/auth/TailscaleIdentityAuth") {}

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(TailscaleConnectRequest));

const isLoopbackPeer = (address: string | undefined): boolean => {
  if (!address) return false;
  const trimmed = address.trim().toLowerCase();
  return trimmed === "127.0.0.1" || trimmed === "::1" || trimmed === "::ffff:127.0.0.1";
};

/** `tailscale serve` appends the peer's tailnet IP (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`). */
const isTailnetIp = (raw: string): boolean => {
  const ip = raw.trim().toLowerCase();
  if (ip.startsWith("fd7a:115c:a1e0:")) return true;
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  return (
    nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    nums[0] === 100 &&
    nums[1]! >= 64 &&
    nums[1]! <= 127
  );
};

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const sharedSubscriptions = yield* Effect.serviceOption(
    SharedUserSubscriptionService.SharedUserSubscriptionService,
  );

  const connect: TailscaleIdentityAuth["Service"]["connect"] = Effect.fn(
    "TailscaleIdentityAuth.connect",
  )(function* (input) {
    if (!ManagedLimits.allowsConnect(policy)) return yield* ManagedLimits.refuseConnect(policy);

    const current = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new TailscaleIdentityInternalError({ cause })),
    );
    if (!current.sharedEnvironment || !current.sharedEnvironmentTailscaleAuth) {
      return yield* new TailscaleIdentityRefusedError({ reason: "disabled" });
    }
    if (!isLoopbackPeer(input.remoteAddress)) {
      return yield* new TailscaleIdentityRefusedError({ reason: "not-loopback" });
    }
    // Team Relay always sets x-forwarded-prefix on tunnelled requests; never trust Tailscale headers over it.
    if ((input.headers["x-forwarded-prefix"] ?? "").trim() !== "") {
      return yield* new TailscaleIdentityRefusedError({ reason: "proxied" });
    }
    const forwardedFor = (input.headers["x-forwarded-for"] ?? "").trim();
    if (forwardedFor !== "") {
      const lastHop = forwardedFor.split(",").at(-1)?.trim() ?? "";
      if (!isTailnetIp(lastHop)) {
        return yield* new TailscaleIdentityRefusedError({ reason: "proxied" });
      }
    }

    const rawLogin = input.headers["tailscale-user-login"]?.trim() ?? "";
    const email = normalizeUserEmail(rawLogin);
    if (!email.includes("@")) {
      return yield* new TailscaleIdentityRefusedError({ reason: "missing-identity" });
    }

    const allowed = new Set(current.sharedEnvironmentAllowedEmails.map(normalizeUserEmail));
    if (!allowed.has(email)) {
      return yield* new TailscaleIdentityRefusedError({ reason: "not-allowed" });
    }

    const { clientProofKeyThumbprint } = yield* decodeRequest(
      new TextDecoder().decode(input.body),
    ).pipe(Effect.mapError((cause) => new TailscaleIdentityRequestError({ cause })));

    const displayName = input.headers["tailscale-user-name"]?.trim() || undefined;
    if (Option.isSome(sharedSubscriptions)) {
      yield* sharedSubscriptions.value.ensureUserProviders({ email, displayName });
    }

    const environmentId = yield* environment.getEnvironmentId;
    const issued = yield* auth.issueConnectCredential({
      proofKeyThumbprint: clientProofKeyThumbprint,
      requireApproval: false,
      subject: userSubjectForEmail(email),
      label: displayName ? `Tailscale (${displayName})` : `Tailscale (${email})`,
    });

    return {
      environmentId,
      credential: issued.credential,
      expiresAt: DateTime.formatIso(issued.expiresAt),
      email,
    };
  });

  return TailscaleIdentityAuth.of({ connect });
});

export const layer = Layer.effect(TailscaleIdentityAuth, make);
