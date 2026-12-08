import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

const hmacKey = (key: Redacted.Redacted<string>, usage: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(Redacted.value(key)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );

/**
 * Names the one account whose backups a sandbox may reach: `<environmentId>.<HMAC>`. It is
 * derived, not stored, because a sandbox's env is part of its create's idempotency key.
 */
export const signSandboxBackupToken = (
  key: Redacted.Redacted<string>,
  environmentId: EnvironmentId,
) =>
  Effect.promise(async () => {
    const mac = await crypto.subtle.sign(
      "HMAC",
      await hmacKey(key, "sign"),
      new TextEncoder().encode(environmentId),
    );
    return `${environmentId}.${Hex.encode(new Uint8Array(mac))}`;
  });

/** The environment id a token was signed for, or undefined when the signature doesn't match. */
export const verifySandboxBackupToken = (key: Redacted.Redacted<string>, token: string) =>
  Effect.promise(async () => {
    const dot = token.lastIndexOf(".");
    const mac = Hex.decode(token.slice(dot + 1));
    if (dot <= 0 || Result.isFailure(mac)) return undefined;
    const environmentId = token.slice(0, dot);
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(key, "verify"),
      new Uint8Array(mac.success),
      new TextEncoder().encode(environmentId),
    );
    return valid ? EnvironmentId.make(environmentId) : undefined;
  });
