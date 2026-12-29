// oxlint-disable effecttsgo/node-builtin-import -- Better Auth is set up and called outside the Effect runtime.
/** What Better Auth encrypts and signs with `BETTER_AUTH_SECRET`, across a change of that secret. */
import * as NodeCrypto from "node:crypto";

import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { notLike } from "drizzle-orm";
import * as Redacted from "effect/Redacted";

import type { AuthSecrets } from "../config.ts";
import type { CloudDatabase } from "../db.ts";
import { mintKeys } from "../persistence/schema.ts";

type Secret = Redacted.Redacted<string>;

/**
 * Better Auth writes the version of the secret before what it encrypts. Taken from the secret, so
 * that it stays the same wherever an operator lists it.
 */
const versionOf = (secret: Secret) =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      Redacted.value(secret),
      "",
      "cabricode:auth-secret-version:v1",
      4,
    ),
  ).readUInt32BE();

const keyOf = (secret: Secret) => ({
  keys: new Map([[versionOf(secret), Redacted.value(secret)]]),
  currentVersion: versionOf(secret),
  // For what was written before versions, which names none.
  legacySecret: Redacted.value(secret),
});

/** `betterAuth` options. `legacySecret` is what `findLegacySecret` found. */
export const betterAuthSecrets = (
  { authSecret, previousAuthSecrets }: AuthSecrets,
  legacySecret: Secret = authSecret,
) => ({
  secret: Redacted.value(legacySecret),
  // It refuses to start when a version is there twice.
  secrets: [
    ...new Map([authSecret, ...previousAuthSecrets].map((secret) => [versionOf(secret), secret])),
  ].map(([version, secret]) => ({ version, value: Redacted.value(secret) })),
});

export const encryptAuthData = (authSecret: Secret, plaintext: Secret) =>
  symmetricEncrypt({ key: keyOf(authSecret), data: Redacted.value(plaintext) });

/** `decryptSecretWithFallback` for what Better Auth encrypts. */
export const decryptAuthDataWithFallback = async (
  currentSecret: Secret,
  previousSecrets: ReadonlyArray<Secret>,
  encrypted: string,
): Promise<{ readonly plaintext: string; readonly usedFallback: boolean }> => {
  const decrypt = (secret: Secret) => symmetricDecrypt({ key: keyOf(secret), data: encrypted });
  try {
    return { plaintext: await decrypt(currentSecret), usedFallback: false };
  } catch (cause) {
    for (const secret of previousSecrets) {
      try {
        return { plaintext: await decrypt(secret), usedFallback: true };
      } catch {
        // The next one may have encrypted it.
      }
    }
    throw cause;
  }
};

/**
 * The secret of data that names no version. Better Auth takes only one for it, and one is enough:
 * all of it is from before secrets could change. The first mint key is as old as any of it.
 */
export const findLegacySecret = async (
  db: CloudDatabase,
  { authSecret, previousAuthSecrets }: AuthSecrets,
): Promise<Secret | undefined> => {
  const [sample] = await db
    .select({ encrypted: mintKeys.privateKeyEncrypted })
    .from(mintKeys)
    .where(notLike(mintKeys.privateKeyEncrypted, "$ba$%"))
    .limit(1);
  if (!sample) return undefined;
  for (const secret of [authSecret, ...previousAuthSecrets]) {
    try {
      await symmetricDecrypt({ key: Redacted.value(secret), data: sample.encrypted });
      return secret;
    } catch {
      // The next one may have encrypted it.
    }
  }
  return undefined;
};

const signatureOf = (secret: Secret, value: string) =>
  NodeCrypto.createHmac("sha256", Redacted.value(secret)).update(value).digest("base64");
const isSame = (a: string, b: string) =>
  a.length === b.length && NodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Signs anew what a previous secret signed, in the cookies and the bearer token of a request.
 * Better Auth checks signatures with the current secret alone, and everyone would be signed out.
 */
export const renewSignatures = (
  { authSecret, previousAuthSecrets }: AuthSecrets,
  headers: Headers,
): Headers => {
  if (previousAuthSecrets.length === 0) return headers;
  const renew = (encoded: string) => {
    let signed: string;
    try {
      signed = decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
    const dot = signed.lastIndexOf(".");
    if (dot === -1) return encoded;
    const [value, signature] = [signed.slice(0, dot), signed.slice(dot + 1)];
    return previousAuthSecrets.some((secret) => isSame(signatureOf(secret, value), signature))
      ? encodeURIComponent(`${value}.${signatureOf(authSecret, value)}`)
      : encoded;
  };
  const renewed = new Headers(headers);
  const cookie = headers.get("cookie");
  if (cookie !== null) {
    const pairs = cookie.split(";").map((pair) => {
      const at = pair.indexOf("=") + 1;
      return `${pair.slice(0, at)}${renew(pair.slice(at).trim())}`;
    });
    renewed.set("cookie", pairs.join(";"));
  }
  const [scheme, token] = headers.get("authorization")?.split(" ") ?? [];
  if (scheme?.toLowerCase() === "bearer" && token) {
    renewed.set("authorization", `Bearer ${renew(token)}`);
  }
  return renewed;
};
