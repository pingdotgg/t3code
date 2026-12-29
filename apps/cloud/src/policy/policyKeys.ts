// oxlint-disable effecttsgo/node-builtin-import -- database transactions, which run outside Effect, make keys.
import * as NodeCrypto from "node:crypto";

import * as Redacted from "effect/Redacted";

import { decryptSecret, encryptSecret } from "../auth/secretCrypto.ts";

/** Bound to its row: a private key copied to another org's does not decrypt. */
const useOf = (keyId: string) => ({ purpose: "cabricode-org-policy-key-v1", rowId: keyId });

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
    privateKeyEncrypted: encryptSecret(authSecret, useOf(id), Redacted.make(privateKey)),
  };
};

/** Throws when it was encrypted under another `BETTER_AUTH_SECRET`. */
export const decryptPolicyKey = (
  authSecret: Redacted.Redacted<string>,
  { id, privateKeyEncrypted }: { readonly id: string; readonly privateKeyEncrypted: string },
) => Redacted.make(decryptSecret(authSecret, useOf(id), privateKeyEncrypted));

/** `openssl pkey -pubin -outform der | sha256sum` prints the same start. */
export const keyFingerprint = (publicKeyPem: string) =>
  NodeCrypto.createHash("sha256")
    .update(NodeCrypto.createPublicKey(publicKeyPem).export({ format: "der", type: "spki" }))
    .digest("hex")
    .slice(0, 16);
