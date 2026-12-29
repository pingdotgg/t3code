import type * as Redacted from "effect/Redacted";

import type { AuthSecrets } from "../config.ts";
import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "./secretCrypto.ts";

/** Bound to its provider: a secret copied to another provider's row does not decrypt. */
export const clientSecretUse = (providerId: string): SecretUse => ({
  purpose: "cabricode:sso-client-secret:v1",
  rowId: providerId,
});

export const encryptClientSecret = (
  authSecret: Redacted.Redacted<string>,
  providerId: string,
  clientSecret: Redacted.Redacted<string>,
) => encryptSecret(authSecret, clientSecretUse(providerId), clientSecret);

export const decryptClientSecret = (
  { authSecret, previousAuthSecrets }: AuthSecrets,
  providerId: string,
  encrypted: string,
) =>
  decryptSecretWithFallback(authSecret, previousAuthSecrets, clientSecretUse(providerId), encrypted)
    .plaintext;
