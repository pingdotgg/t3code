// oxlint-disable effecttsgo/node-builtin-import -- Better Auth hooks decrypt outside the Effect runtime.
import * as NodeCrypto from "node:crypto";

import * as Redacted from "effect/Redacted";

const VERSION = "v1";

/** What a secret is for, and the row that holds it. It decrypts for that alone. */
export interface SecretUse {
  /** HKDF info: one per kind of secret, so that no two kinds share a key. */
  readonly purpose: string;
  readonly rowId: string;
}

const deriveKey = (authSecret: Redacted.Redacted<string>, purpose: string) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", Redacted.value(authSecret), "", purpose, 32));

export const encryptSecret = (
  authSecret: Redacted.Redacted<string>,
  { purpose, rowId }: SecretUse,
  secret: Redacted.Redacted<string>,
): string => {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", deriveKey(authSecret, purpose), iv);
  cipher.setAAD(Buffer.from(rowId));
  const ciphertext = Buffer.concat([cipher.update(Redacted.value(secret), "utf8"), cipher.final()]);
  return [
    VERSION,
    ...[iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")),
  ].join(".");
};

/** Throws when it was changed, moved, or encrypted under another `BETTER_AUTH_SECRET`. */
export const decryptSecret = (
  authSecret: Redacted.Redacted<string>,
  { purpose, rowId }: SecretUse,
  encrypted: string,
): string => {
  const [version, ...parts] = encrypted.split(".");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  if (version !== VERSION || parts.length !== 3 || !iv || !tag || !ciphertext) {
    throw new Error("The stored secret has an unknown format");
  }
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", deriveKey(authSecret, purpose), iv, {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(rowId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
};

/** `usedFallback` says that a previous secret read it. Throws as `decryptSecret` when none does. */
export const decryptSecretWithFallback = (
  currentSecret: Redacted.Redacted<string>,
  previousSecrets: ReadonlyArray<Redacted.Redacted<string>>,
  use: SecretUse,
  encrypted: string,
): { readonly plaintext: string; readonly usedFallback: boolean } => {
  try {
    return { plaintext: decryptSecret(currentSecret, use, encrypted), usedFallback: false };
  } catch (cause) {
    for (const secret of previousSecrets) {
      try {
        return { plaintext: decryptSecret(secret, use, encrypted), usedFallback: true };
      } catch {
        // The next one may have encrypted it.
      }
    }
    throw cause;
  }
};
