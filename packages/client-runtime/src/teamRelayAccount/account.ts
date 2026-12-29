import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { nostrAuthorizationHeader } from "@t3tools/shared/nip98";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const Hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * The phone's signed-in account: docs/internals/23_mobile-account.md. `secretKey` is the
 * credential, so this is kept only in the platform's secure storage and never logged.
 */
export const TeamRelayAccount = Schema.Struct({
  secretKey: Hex64,
  /** The relay's person id. */
  personId: TrimmedNonEmptyString,
  displayName: Schema.String,
  /** The relay's `https:` origin. */
  relayUrl: TrimmedNonEmptyString,
});
export type TeamRelayAccount = typeof TeamRelayAccount.Type;

export const TeamRelayAccountJson = Schema.fromJsonString(TeamRelayAccount);

export interface TeamRelayAccountConfig {
  readonly relayUrl: string;
  readonly truSphereUrl: string;
}

/** The build's relay and TruSphere origins, or null when either is missing or not https. */
export function resolveTeamRelayAccountConfig(input: {
  readonly relayUrl?: unknown;
  readonly truSphereUrl?: unknown;
}): TeamRelayAccountConfig | null {
  const origin = (value: unknown) => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value.trim().replace(/^wss:/, "https:"));
      return url.protocol === "https:" ? url.origin : null;
    } catch {
      return null;
    }
  };
  const relayUrl = origin(input.relayUrl);
  const truSphereUrl = origin(input.truSphereUrl);
  return relayUrl && truSphereUrl ? { relayUrl, truSphereUrl } : null;
}

export const signedRequestHeader = Effect.fn("teamRelayAccount.signRequest")(function* (input: {
  readonly secretKey: string;
  readonly url: string;
  readonly method: string;
  readonly body?: Uint8Array;
}) {
  const random = yield* SecureRandom.SecureRandom;
  return nostrAuthorizationHeader({
    secretKey: Result.getOrThrow(Hex.decode(input.secretKey)),
    url: input.url,
    method: input.method,
    body: input.body,
    createdAt: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    random: yield* random.randomBytes(48),
  });
});
