import type * as Redacted from "effect/Redacted";

import { decryptSecret, encryptSecret } from "./secretCrypto.ts";

/** Bound to its provider: a secret copied to another provider's row does not decrypt. */
const useBy = (providerId: string) => ({
  purpose: "cabricode:sso-client-secret:v1",
  rowId: providerId,
});

export const encryptClientSecret = (
  authSecret: Redacted.Redacted<string>,
  providerId: string,
  clientSecret: Redacted.Redacted<string>,
) => encryptSecret(authSecret, useBy(providerId), clientSecret);

export const decryptClientSecret = (
  authSecret: Redacted.Redacted<string>,
  providerId: string,
  encrypted: string,
) => decryptSecret(authSecret, useBy(providerId), encrypted);
