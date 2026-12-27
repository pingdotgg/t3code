import type { CryptoKey } from "@alchemy.run/gcp/KMS/CryptoKey";
import { Decrypt } from "@alchemy.run/gcp/KMS/Decrypt";
import { Encrypt } from "@alchemy.run/gcp/KMS/Encrypt";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fromBase64, toBase64 } from "../KeyWrap.ts";
import { type KeptKeyOptions, keptReceiptKey, ReceiptKey, ReceiptKeyError } from "../ReceiptKey.ts";

/** What a receipt signing key is bound to: Cloud KMS unwraps it for no other use. */
const PURPOSE = toBase64(new TextEncoder().encode("alchemy-domain-receipt-key"));

const failed = (cause: { readonly message: string }) =>
  ReceiptKeyError.make({ reason: cause.message });

const missing = () => ReceiptKeyError.make({ reason: "Cloud KMS returned no key" });

/** Options for {@link KmsReceiptKey}. */
export interface KmsReceiptKeyOptions extends KeptKeyOptions {}

/**
 * Sign receipts with keys a Cloud KMS key wraps, calling Cloud KMS once per
 * signing key instead of once per receipt. Each process makes a signing key,
 * has Cloud KMS wrap it (`encrypt`), signs with it in memory for `keep`,
 * then makes another. A signature carries its key as Cloud KMS wrapped it,
 * so any process checks it with one `decrypt` the first time it sees that
 * key, and keeps the key for `keep`.
 *
 * Cloud KMS operations grow with processes, not traffic: each process makes
 * one `encrypt` per `keep`, and at most one `decrypt` per key it is shown,
 * never more than one per refused read. Fifty processes with the default
 * `keep` of 15 minutes make about 144,000 `encrypt` operations a month,
 * however many commands they serve. What it trades: a signing key is in the
 * process's memory, Cloud Audit Logs record one operation per key rather
 * than per receipt, and a process whose access to the key is revoked signs
 * and checks for up to `keep` more.
 *
 * Use {@link KmsMacReceiptKey} when the key must never leave Cloud KMS, at
 * one operation per receipt. See
 * [Cloud KMS pricing](https://cloud.google.com/kms/pricing).
 *
 * ### Signing receipts with keys Cloud KMS wraps
 * **Example:** A Cloud KMS key for receipts
 * ```typescript
 * import * as DomainGCP from "@alchemy.run/domain/GCP";
 * import * as GCP from "@alchemy.run/gcp";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 *
 * export const ReceiptRootKey = Effect.gen(function* () {
 *   const keyRing = yield* GCP.KMS.KeyRing("Receipts", { location: "us-central1" });
 *   return yield* GCP.KMS.CryptoKey("ReceiptRootKey", { keyRing: keyRing.name });
 * });
 *
 * export const Receipts = DomainGCP.KmsReceiptKey(ReceiptRootKey).pipe(
 *   Layer.provide(Layer.mergeAll(GCP.KMS.EncryptHttp, GCP.KMS.DecryptHttp)),
 * );
 * ```
 *
 * ### Tuning how often Cloud KMS is called
 * `keep` sets how long a process signs with one key and keeps each key it
 * unwrapped. Raise it to call Cloud KMS less; lower it to cut a revoked
 * process off sooner.
 *
 * **Example:** A new signing key every hour
 * ```typescript
 * DomainGCP.KmsReceiptKey(ReceiptRootKey, { keep: "1 hour" });
 * ```
 *
 * @layer
 * @provides Domain.ReceiptKey
 */
export const KmsReceiptKey = <E = never, R = never>(
  key: CryptoKey | Effect.Effect<CryptoKey, E, R>,
  options: KmsReceiptKeyOptions = {},
): Layer.Layer<ReceiptKey, E, R | Encrypt | Decrypt> =>
  Layer.effect(
    ReceiptKey,
    Effect.gen(function* () {
      const root = Effect.isEffect(key) ? yield* key : key;
      const encrypt = yield* Encrypt(root);
      const decrypt = yield* Decrypt(root);
      return keptReceiptKey({
        keep: options.keep,
        // The KMS bindings run inside the Api's runtime, which provides RuntimeContext.
        make: Effect.gen(function* () {
          const signing = yield* Effect.sync(() => crypto.getRandomValues(new Uint8Array(32)));
          const sealed = yield* encrypt({
            plaintext: toBase64(signing),
            additionalAuthenticatedData: PURPOSE,
          }).pipe(Effect.mapError(failed));
          if (sealed.ciphertext === undefined) return yield* missing();
          return { key: signing, wrapped: fromBase64(sealed.ciphertext) };
        }) as unknown as Effect.Effect<
          { key: Uint8Array<ArrayBuffer>; wrapped: Uint8Array<ArrayBuffer> },
          ReceiptKeyError
        >,
        unwrap: ((wrapped: Uint8Array<ArrayBuffer>) =>
          Effect.gen(function* () {
            const opened = yield* decrypt({
              ciphertext: toBase64(wrapped),
              additionalAuthenticatedData: PURPOSE,
            }).pipe(Effect.mapError(failed));
            if (opened.plaintext === undefined) return yield* missing();
            // Cloud KMS decodes the plaintext as a secret (`Redacted`).
            const plaintext: string | Redacted.Redacted<string> = opened.plaintext;
            return fromBase64(
              Redacted.isRedacted(plaintext) ? Redacted.value(plaintext) : plaintext,
            );
          })) as unknown as (
          wrapped: Uint8Array<ArrayBuffer>,
        ) => Effect.Effect<Uint8Array<ArrayBuffer>, ReceiptKeyError>,
      });
    }),
  );
