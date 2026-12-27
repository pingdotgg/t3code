import type { AliasName } from "@alchemy.run/aws/KMS/Alias";
import { Decrypt } from "@alchemy.run/aws/KMS/Decrypt";
import { GenerateDataKey } from "@alchemy.run/aws/KMS/GenerateDataKey";
import type { Key } from "@alchemy.run/aws/KMS/Key";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { type KeptKeyOptions, keptReceiptKey, ReceiptKey, ReceiptKeyError } from "../ReceiptKey.ts";

/** What a receipt signing key is bound to: KMS unwraps it for no other use. */
const CONTEXT = { purpose: "alchemy-domain-receipt-key" };

const plain = (value: Uint8Array | Redacted.Redacted<Uint8Array>) =>
  new Uint8Array(Redacted.isRedacted(value) ? Redacted.value(value) : value);

const failed = (cause: { readonly message: string }) =>
  ReceiptKeyError.make({ reason: cause.message });

const missing = () => ReceiptKeyError.make({ reason: "KMS returned no key" });

/** Options for {@link KmsReceiptKey}. */
export interface KmsReceiptKeyOptions extends KeptKeyOptions {}

/**
 * Sign receipts with keys an AWS KMS key wraps, calling KMS once per signing
 * key instead of once per receipt. Each process has KMS make a signing key
 * (`GenerateDataKey`), signs with it in memory for `keep`, then makes
 * another. A signature carries its key as KMS wrapped it, so any process
 * checks it with one `Decrypt` the first time it sees that key, and keeps the
 * key for `keep`.
 *
 * KMS requests grow with processes, not traffic: each process makes one
 * `GenerateDataKey` per `keep`, and at most one `Decrypt` per key it is
 * shown, never more than one per refused read. Fifty processes with the
 * default `keep` of 15 minutes make about 144,000 `GenerateDataKey`
 * requests a month, however many commands they serve. What it
 * trades: a signing key is in the process's memory, CloudTrail logs one
 * request per key rather than per receipt, and a process whose access to KMS
 * is revoked signs and checks for up to `keep` more.
 *
 * Use {@link KmsMacReceiptKey} when the key must never leave KMS, at one KMS
 * request per receipt. See [KMS pricing](https://aws.amazon.com/kms/pricing/).
 *
 * ### Signing receipts with keys KMS wraps
 * **Example:** A KMS key for receipts
 * ```typescript
 * import * as AWS from "@alchemy.run/aws";
 * import * as DomainAWS from "@alchemy.run/domain/AWS";
 * import * as Layer from "effect/Layer";
 *
 * export const ReceiptRootKey = AWS.KMS.Key("ReceiptRootKey");
 *
 * export const Receipts = DomainAWS.KmsReceiptKey(ReceiptRootKey).pipe(
 *   Layer.provide(Layer.mergeAll(AWS.KMS.GenerateDataKeyHttp, AWS.KMS.DecryptHttp)),
 * );
 * ```
 *
 * ### Tuning how often KMS is called
 * `keep` sets how long a process signs with one key and keeps each key it
 * unwrapped. Raise it to call KMS less; lower it to cut a revoked process off
 * sooner.
 *
 * **Example:** A new signing key every hour
 * ```typescript
 * DomainAWS.KmsReceiptKey(ReceiptRootKey, { keep: "1 hour" });
 * ```
 *
 * @layer
 * @provides Domain.ReceiptKey
 */
export const KmsReceiptKey = <E = never, R = never>(
  key: Key | AliasName | Effect.Effect<Key, E, R>,
  options: KmsReceiptKeyOptions = {},
): Layer.Layer<ReceiptKey, E, R | GenerateDataKey | Decrypt> =>
  Layer.effect(
    ReceiptKey,
    Effect.gen(function* () {
      const root = Effect.isEffect(key) ? yield* key : key;
      const generate = yield* GenerateDataKey(root);
      const decrypt = yield* Decrypt(root);
      const kept = keptReceiptKey({
        keep: options.keep,
        // The KMS bindings run inside the Api's runtime, which provides RuntimeContext.
        make: Effect.gen(function* () {
          const made = yield* generate({ KeySpec: "AES_256", EncryptionContext: CONTEXT }).pipe(
            Effect.mapError(failed),
          );
          if (made.Plaintext === undefined || made.CiphertextBlob === undefined) {
            return yield* missing();
          }
          return { key: plain(made.Plaintext), wrapped: new Uint8Array(made.CiphertextBlob) };
        }) as unknown as Effect.Effect<
          { key: Uint8Array<ArrayBuffer>; wrapped: Uint8Array<ArrayBuffer> },
          ReceiptKeyError
        >,
        unwrap: ((wrapped: Uint8Array<ArrayBuffer>) =>
          Effect.gen(function* () {
            const opened = yield* decrypt({
              CiphertextBlob: wrapped,
              EncryptionContext: CONTEXT,
            }).pipe(Effect.mapError(failed));
            if (opened.Plaintext === undefined) return yield* missing();
            return plain(opened.Plaintext);
          })) as unknown as (
          wrapped: Uint8Array<ArrayBuffer>,
        ) => Effect.Effect<Uint8Array<ArrayBuffer>, ReceiptKeyError>,
      });
      return kept;
    }),
  );
