import type { AliasName } from "@alchemy.run/aws/KMS/Alias";
import { GenerateMac } from "@alchemy.run/aws/KMS/GenerateMac";
import type { Key } from "@alchemy.run/aws/KMS/Key";
import { VerifyMac } from "@alchemy.run/aws/KMS/VerifyMac";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { ReceiptKey, ReceiptKeyError, signedBytes } from "../ReceiptKey.ts";

const failed = (cause: { readonly message: string }) =>
  ReceiptKeyError.make({ reason: cause.message });

/**
 * Sign receipts with an HMAC key in AWS KMS (`GenerateMac`, checked with
 * `VerifyMac`). The key never leaves KMS: no process ever holds it, and
 * CloudTrail logs every signature and every check.
 *
 * That costs one KMS request per receipt: one `GenerateMac` per command
 * (and per commit of a Decision), and one `VerifyMac` per signed receipt a
 * refused read passes back. At a million commands a month that is a million
 * requests, and KMS throttles them with your account's request quota. Use
 * {@link KmsReceiptKey} to call KMS once per process every few minutes
 * instead.
 *
 * ### Signing receipts inside KMS
 * **Example:** An HMAC key for receipts
 * ```typescript
 * import * as AWS from "@alchemy.run/aws";
 * import * as DomainAWS from "@alchemy.run/domain/AWS";
 * import * as Layer from "effect/Layer";
 *
 * export const ReceiptMacKey = AWS.KMS.Key("ReceiptMacKey", {
 *   keySpec: "HMAC_256",
 *   keyUsage: "GENERATE_VERIFY_MAC",
 * });
 *
 * export const Receipts = DomainAWS.KmsMacReceiptKey(ReceiptMacKey).pipe(
 *   Layer.provide(Layer.mergeAll(AWS.KMS.GenerateMacHttp, AWS.KMS.VerifyMacHttp)),
 * );
 * ```
 *
 * @layer
 * @provides Domain.ReceiptKey
 */
export const KmsMacReceiptKey = <E = never, R = never>(
  key: Key | AliasName | Effect.Effect<Key, E, R>,
): Layer.Layer<ReceiptKey, E, R | GenerateMac | VerifyMac> =>
  Layer.effect(
    ReceiptKey,
    Effect.gen(function* () {
      const macKey = Effect.isEffect(key) ? yield* key : key;
      const generate = yield* GenerateMac(macKey);
      const verify = yield* VerifyMac(macKey);
      return ReceiptKey.of({
        sign: Effect.fn(function* (write) {
          const made = yield* generate({
            Message: signedBytes(write),
            MacAlgorithm: "HMAC_SHA_256",
          }).pipe(Effect.mapError(failed));
          if (made.Mac === undefined) {
            return yield* ReceiptKeyError.make({ reason: "KMS returned no MAC" });
          }
          return Base64Url.encode(made.Mac);
        }),
        verify: Effect.fn(function* (write, signature) {
          const mac = Base64Url.decode(signature);
          // A signature that is not base64url is not this key's.
          if (Result.isFailure(mac)) return false;
          const checked = yield* verify({
            Message: signedBytes(write),
            Mac: mac.success,
            MacAlgorithm: "HMAC_SHA_256",
          }).pipe(
            // KMS answers a MAC that does not match with an error, not `MacValid: false`.
            Effect.catchTag("KMSInvalidMacException", () => Effect.succeed({ MacValid: false })),
            Effect.mapError(failed),
          );
          return checked.MacValid === true;
        }),
      });
    }),
  );
