import * as GCP from "@alchemy.run/gcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { reveal } from "../../../Utils/Reveal.ts";
import { serveProbes } from "../../bindingHost.ts";
import { KEY_RING_ID, kmsTestId } from "../common.ts";

/** Key the bindings are granted on (roles/cloudkms.cryptoKey{En,De}crypter). */
export const Cipher = Effect.gen(function* () {
  const ring = yield* GCP.KMS.KeyRing("Keys", {
    keyRingId: KEY_RING_ID,
    location: "us-central1",
  });
  return yield* GCP.KMS.CryptoKey("Cipher", {
    keyRing: ring.name,
    cryptoKeyId: kmsTestId("binding"),
  });
});

/** A MAC key, and the version the MAC bindings are granted on (roles/cloudkms.{signer,verifier}). */
export const MacKey = Effect.gen(function* () {
  const ring = yield* GCP.KMS.KeyRing("Keys", {
    keyRingId: KEY_RING_ID,
    location: "us-central1",
  });
  return yield* GCP.KMS.CryptoKey("MacKey", {
    keyRing: ring.name,
    cryptoKeyId: kmsTestId("binding-mac"),
    purpose: "MAC",
    versionTemplate: { algorithm: "HMAC_SHA256" },
    skipInitialVersionCreation: true,
  });
});

export const MacVersion = Effect.gen(function* () {
  const key = yield* MacKey;
  return yield* GCP.KMS.CryptoKeyVersion("MacVersion", { cryptoKey: key.name });
});

/**
 * Effect-native Cloud Run service exercising every KMS binding as its own
 * runtime service account. Deployed from {@link ../Bindings.test.ts}.
 */
export default class KmsBindingsHost extends GCP.Function<KmsBindingsHost>()(
  "KmsBindingsHost",
  { main: import.meta.url, invokerIamDisabled: true },
  Effect.gen(function* () {
    const encrypt = yield* GCP.KMS.Encrypt(Cipher);
    const decrypt = yield* GCP.KMS.Decrypt(Cipher);
    const macSign = yield* GCP.KMS.MacSign(MacVersion);
    const macVerify = yield* GCP.KMS.MacVerify(MacVersion);
    const plaintext = btoa("alchemy-kms-binding");

    return {
      fetch: serveProbes({
        roundTrip: Effect.gen(function* () {
          const encrypted = yield* encrypt({ plaintext });
          const decrypted = yield* decrypt({ ciphertext: encrypted.ciphertext });
          return {
            plaintext,
            ciphertext: encrypted.ciphertext,
            decrypted: reveal(decrypted.plaintext ?? ""),
          };
        }),
        mac: Effect.gen(function* () {
          const { mac } = yield* macSign({ data: plaintext });
          const same = yield* macVerify({ data: plaintext, mac });
          const other = yield* macVerify({ data: btoa("another message"), mac });
          // Cloud KMS leaves `success` out when it is false.
          return {
            signed: typeof mac === "string",
            same: same.success === true,
            other: other.success === true,
          };
        }),
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        GCP.KMS.EncryptHttp,
        GCP.KMS.DecryptHttp,
        GCP.KMS.MacSignHttp,
        GCP.KMS.MacVerifyHttp,
      ),
    ),
  ),
) {}
