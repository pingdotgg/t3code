// oxlint-disable effecttsgo/node-builtin-import -- Better Auth hooks decrypt outside the Effect runtime.
import * as NodeCrypto from "node:crypto";

import * as Redacted from "effect/Redacted";

const VERSION = "v1";

const deriveKey = (authSecret: Redacted.Redacted<string>) =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      Redacted.value(authSecret),
      "",
      `cabricode:sso-client-secret:${VERSION}`,
      32,
    ),
  );

/** Bound to its provider: a secret copied to another provider's row does not decrypt. */
export const encryptClientSecret = (
  authSecret: Redacted.Redacted<string>,
  providerId: string,
  clientSecret: Redacted.Redacted<string>,
): string => {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", deriveKey(authSecret), iv);
  cipher.setAAD(Buffer.from(providerId));
  const ciphertext = Buffer.concat([
    cipher.update(Redacted.value(clientSecret), "utf8"),
    cipher.final(),
  ]);
  return [
    VERSION,
    ...[iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")),
  ].join(".");
};

/** Throws when it was changed, moved, or encrypted under another `BETTER_AUTH_SECRET`. */
export const decryptClientSecret = (
  authSecret: Redacted.Redacted<string>,
  providerId: string,
  encrypted: string,
): string => {
  const [version, ...parts] = encrypted.split(".");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  if (version !== VERSION || parts.length !== 3 || !iv || !tag || !ciphertext) {
    throw new Error("The stored client secret has an unknown format");
  }
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", deriveKey(authSecret), iv, {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(providerId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
};
