import type { CryptoKeyVersion } from "@alchemy.run/gcp/KMS/CryptoKeyVersion";
import { MacSign } from "@alchemy.run/gcp/KMS/MacSign";
import { MacVerify } from "@alchemy.run/gcp/KMS/MacVerify";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { fromBase64, toBase64 } from "../KeyWrap.ts";
import { ReceiptKey, ReceiptKeyError, signedBytes } from "../ReceiptKey.ts";

const failed = (cause: { readonly message: string }) =>
  ReceiptKeyError.make({ reason: cause.message });

/**
 * Sign receipts with a MAC key in Cloud KMS (`macSign`, checked with
 * `macVerify`). The key never leaves Cloud KMS: no process ever holds it,
 * and Cloud Audit Logs can record every signature and every check.
 *
 * That costs one Cloud KMS operation per receipt: one `macSign` per command
 * (and per commit of a Decision), and one `macVerify` per signed receipt a
 * refused read passes back. At a million commands a month that is a million
 * operations, under your project's Cloud KMS quota. Use
 * {@link KmsReceiptKey} to call Cloud KMS once per process every few minutes
 * instead.
 *
 * A MAC key has no primary version: receipts are signed with the version you
 * pass. Signing with a new version leaves receipts signed by the old one
 * unchecked, so a caller holding one is refused at once rather than waiting.
 *
 * ### Signing receipts inside Cloud KMS
 * **Example:** A MAC key for receipts
 * ```typescript
 * import * as DomainGCP from "@alchemy.run/domain/GCP";
 * import * as GCP from "@alchemy.run/gcp";
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 *
 * export const ReceiptMacVersion = Effect.gen(function* () {
 *   const keyRing = yield* GCP.KMS.KeyRing("Receipts", { location: "us-central1" });
 *   const key = yield* GCP.KMS.CryptoKey("ReceiptMacKey", {
 *     keyRing: keyRing.name,
 *     purpose: "MAC",
 *     versionTemplate: { algorithm: "HMAC_SHA256" },
 *     skipInitialVersionCreation: true,
 *   });
 *   return yield* GCP.KMS.CryptoKeyVersion("ReceiptMacVersion", { cryptoKey: key.name });
 * });
 *
 * export const Receipts = DomainGCP.KmsMacReceiptKey(ReceiptMacVersion).pipe(
 *   Layer.provide(Layer.mergeAll(GCP.KMS.MacSignHttp, GCP.KMS.MacVerifyHttp)),
 * );
 * ```
 *
 * @layer
 * @provides Domain.ReceiptKey
 */
export const KmsMacReceiptKey = <E = never, R = never>(
  version: CryptoKeyVersion | Effect.Effect<CryptoKeyVersion, E, R>,
): Layer.Layer<ReceiptKey, E, R | MacSign | MacVerify> =>
  Layer.effect(
    ReceiptKey,
    Effect.gen(function* () {
      const macVersion = Effect.isEffect(version) ? yield* version : version;
      const sign = yield* MacSign(macVersion);
      const verify = yield* MacVerify(macVersion);
      return ReceiptKey.of({
        sign: Effect.fn(function* (write) {
          const made = yield* sign({ data: toBase64(signedBytes(write)) }).pipe(
            Effect.mapError(failed),
          );
          if (made.mac === undefined) {
            return yield* ReceiptKeyError.make({ reason: "Cloud KMS returned no MAC" });
          }
          // URL-safe: a published HttpApi takes it as a query parameter.
          return Base64Url.encode(fromBase64(made.mac));
        }),
        verify: Effect.fn(function* (write, signature) {
          const mac = Base64Url.decode(signature);
          // A signature that is not base64url is not this key's.
          if (Result.isFailure(mac)) return false;
          const checked = yield* verify({
            data: toBase64(signedBytes(write)),
            mac: toBase64(mac.success),
          }).pipe(Effect.mapError(failed));
          return checked.success === true;
        }),
      });
    }),
  );
