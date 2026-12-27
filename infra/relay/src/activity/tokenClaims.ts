import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";

import type { DeviceCopy } from "./accountCopy.ts";
import type { TokenClaim } from "./PushTokenOwnerObject.ts";

type TokenKind = "push" | "activity";

/** Names a token's owner object without putting the token in the name. */
const tokenDigest = Effect.fnUntraced(function* (
  platform: DeviceCopy["platform"],
  kind: TokenKind,
  token: string,
) {
  const digest = yield* Digest.Digest;
  const key = `${platform === "ios" ? "apns" : "fcm"}:${kind}:${token}`;
  return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key)));
});

const epochMs = (iso: string) =>
  Option.match(DateTime.make(iso), { onNone: () => 0, onSome: (at) => at.epochMilliseconds });

/** Claims every token of a copied account as of when its device registered it. */
export const claimDeviceTokens = Effect.fn("relay.activity_account.claim_device_tokens")(
  function* <R>(input: {
    readonly userId: string;
    readonly devices: ReadonlyArray<DeviceCopy>;
    readonly claim: (digest: string, claim: TokenClaim) => Effect.Effect<string | null, never, R>;
  }) {
    let refused = 0;
    for (const device of input.devices) {
      const holder = { userId: input.userId, deviceId: device.device_id };
      const tokens = [
        ["push", device.push_token, device.registered_at],
        ["activity", device.activity_push_token, device.remote_started_at ?? device.registered_at],
      ] as const;
      for (const [kind, token, registeredAt] of tokens) {
        if (token === null) continue;
        const digest = yield* tokenDigest(device.platform, kind, token);
        const claimId = yield* input.claim(digest, { holder, registeredAt: epochMs(registeredAt) });
        if (claimId === null) refused += 1;
      }
    }
    // Postgres gives a token to one device, so a refusal means the two disagree.
    yield* Effect.annotateCurrentSpan({ "relay.activity_shadow.tokens_refused": refused });
    return refused;
  },
  Effect.provide(Digest.layerWebCrypto),
  Effect.orDie,
);
