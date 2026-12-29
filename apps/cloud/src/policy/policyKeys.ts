// oxlint-disable effecttsgo/node-builtin-import -- database transactions, which run outside Effect, make keys.
import * as NodeCrypto from "node:crypto";

import * as Redacted from "effect/Redacted";

import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "../auth/secretCrypto.ts";
import type { AuthSecrets } from "../config.ts";

/** Bound to its row: a private key copied to another org's does not decrypt. */
export const policyKeyUse = (keyId: string): SecretUse => ({
  purpose: "cabricode-org-policy-key-v1",
  rowId: keyId,
});

export const generatePolicyKey = (authSecret: Redacted.Redacted<string>) => {
  const id = NodeCrypto.randomUUID();
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
  return {
    id,
    // Hosts trim it when they read a pointer, so every place shows the same text.
    publicKeyPem: publicKey.trim(),
    privateKeyEncrypted: encryptSecret(authSecret, policyKeyUse(id), Redacted.make(privateKey)),
  };
};

/** Throws when none of the secrets encrypted it. */
export const decryptPolicyKey = (
  { authSecret, previousAuthSecrets }: AuthSecrets,
  { id, privateKeyEncrypted }: { readonly id: string; readonly privateKeyEncrypted: string },
) =>
  Redacted.make(
    decryptSecretWithFallback(
      authSecret,
      previousAuthSecrets,
      policyKeyUse(id),
      privateKeyEncrypted,
    ).plaintext,
  );

/** `openssl pkey -pubin -outform der | sha256sum` prints the same start. */
export const keyFingerprint = (publicKeyPem: string) =>
  NodeCrypto.createHash("sha256")
    .update(NodeCrypto.createPublicKey(publicKeyPem).export({ format: "der", type: "spki" }))
    .digest("hex")
    .slice(0, 16);
