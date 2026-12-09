import { it, assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as PolicyCrypto from "./crypto.ts";

const KEK = "test-master-kek-32-bytes-minimum-entropy";
const encoder = new TextEncoder();
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

// Pins the stored format, so rows written before the move to effect/crypto stay readable.
it.effect("encrypts a secret as AES-256-GCM under SHA-256 of the key, bound to its AAD", () =>
  Effect.gen(function* () {
    const crypto = yield* PolicyCrypto.PolicyCrypto;
    const aad = JSON.stringify(["plana:secret:v1", "acme", "", "API_KEY"]);
    const { ciphertext, iv } = yield* crypto.encryptSecret({
      plaintext: Redacted.make("sk-live-value"),
      aad,
    });

    const plaintext = yield* Effect.promise(async () => {
      const subtle = globalThis.crypto.subtle;
      const keyBytes = await subtle.digest("SHA-256", encoder.encode(KEK));
      const key = await subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
      const decrypted = await subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(iv), additionalData: encoder.encode(aad) },
        key,
        fromBase64(ciphertext),
      );
      return new TextDecoder().decode(decrypted);
    });
    assert.equal(plaintext, "sk-live-value");
  }).pipe(Effect.provide(PolicyCrypto.layer(Redacted.make(KEK)))),
);
