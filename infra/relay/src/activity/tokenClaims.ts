import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";

import type { DeviceCopy } from "./accountCopy.ts";
import type { TokenClaim } from "./PushTokenOwnerObject.ts";

export type TokenKind = "push" | "activity";

/** Names a token's owner object without putting the token in the name. */
export const tokenDigest = Effect.fnUntraced(
  function* (platform: DeviceCopy["platform"], kind: TokenKind, token: string) {
    const digest = yield* Digest.Digest;
    const key = `${platform === "ios" ? "apns" : "fcm"}:${kind}:${token}`;
    return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key)));
  },
  Effect.provide(Digest.layerWebCrypto),
  Effect.orDie,
);

const epochMs = (iso: string) =>
  Option.match(DateTime.make(iso), { onNone: () => 0, onSome: (at) => at.epochMilliseconds });

/**
 * Claims every token of a copied account as of when its device registered it. Returns the devices
 * without the tokens that have moved on to another account.
 */
export const claimDeviceTokens = Effect.fn("relay.activity_account.claim_device_tokens")(function* <
  R,
>(input: {
  readonly userId: string;
  readonly devices: ReadonlyArray<DeviceCopy>;
  readonly claim: (digest: string, claim: TokenClaim) => Effect.Effect<boolean, never, R>;
}) {
  let refused = 0;
  const claimToken = Effect.fnUntraced(function* (
    device: DeviceCopy,
    kind: TokenKind,
    token: string | null,
    registeredAt: string,
  ) {
    if (token === null) return true;
    const claimed = yield* input.claim(yield* tokenDigest(device.platform, kind, token), {
      holder: { userId: input.userId, deviceId: device.device_id },
      registeredAt: epochMs(registeredAt),
    });
    if (!claimed) refused += 1;
    return claimed;
  });
  const devices = yield* Effect.forEach(input.devices, (device) =>
    Effect.gen(function* () {
      const { push_token: push, activity_push_token: activity, registered_at: at } = device;
      const ownsPush = yield* claimToken(device, "push", push, at);
      const cardAt = device.remote_started_at ?? at;
      const ownsActivity = yield* claimToken(device, "activity", activity, cardAt);
      return {
        ...device,
        push_token: ownsPush ? push : null,
        activity_push_token: ownsActivity ? activity : null,
      };
    }),
  );
  // Postgres gives a token to one device, so a refusal in shadow means the two disagree.
  return { devices, refused };
});
