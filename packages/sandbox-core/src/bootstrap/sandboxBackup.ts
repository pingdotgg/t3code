import { EnvironmentId } from "@t3tools/contracts";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/**
 * Names the one account whose backups a sandbox may reach: `<environmentId>.<HMAC>`. It is
 * derived, not stored, because a sandbox's env is part of its create's idempotency key.
 */
export const signSandboxBackupToken = Effect.fn("SandboxBackup.signToken")(
  function* (key: Redacted.Redacted<string>, environmentId: EnvironmentId) {
    const mac = yield* Mac.Mac;
    const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));
    const signature = yield* mac.sign(macKey, encoder.encode(`${TOKEN_DOMAIN}${environmentId}`));
    return `${environmentId}.${Hex.encode(signature)}`;
  },
  Effect.provide(layerMac),
  Effect.orDie,
);

/** The environment id a token was signed for, or undefined when the signature doesn't match. */
export const verifySandboxBackupToken = Effect.fn("SandboxBackup.verifyToken")(
  function* (key: Redacted.Redacted<string>, token: string) {
    const dot = token.lastIndexOf(".");
    const tag = Hex.decode(token.slice(dot + 1));
    if (dot <= 0 || Result.isFailure(tag)) return undefined;
    const environmentId = decodeEnvironmentId(token.slice(0, dot));
    if (Option.isNone(environmentId)) return undefined;
    const mac = yield* Mac.Mac;
    const macKey = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(key)));
    const valid = yield* mac.verify(
      macKey,
      tag.success,
      encoder.encode(`${TOKEN_DOMAIN}${environmentId.value}`),
    );
    // Accept legacy tokens signed over bare environmentId for already-provisioned sandboxes.
    const validLegacy = yield* mac.verify(macKey, tag.success, encoder.encode(environmentId.value));
    return valid || validLegacy ? environmentId.value : undefined;
  },
  Effect.provide(layerMac),
  Effect.orDie,
);
