import type * as kms from "@distilled.cloud/gcp/cloudkms_v1";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { CryptoKeyVersion } from "./CryptoKeyVersion.ts";

export interface MacVerifyRequest extends kms.MacVerifyRequest {}

/**
 * Runtime binding for Cloud KMS `cryptoKeyVersions.macVerify`.
 *
 * Bind this operation to a {@link CryptoKeyVersion} of a CryptoKey whose
 * purpose is `MAC`, in a Function/Action init phase, and provide
 * {@link MacVerifyHttp}. A MAC key has no primary version, so the binding is to
 * the version that checks. The host is granted on the version's CryptoKey.
 *
 * ### Checking a MAC tag
 * **Example:** Check an HMAC tag
 * ```typescript
 * const macVerify = yield* GCP.KMS.MacVerify(version);
 * const { success } = yield* macVerify({ data: btoa("hello"), mac });
 * ```
 *
 * @binding
 * @category KMS
 */
export interface MacVerify extends Binding.Service<
  MacVerify,
  "GCP.KMS.MacVerify",
  (
    version: CryptoKeyVersion,
  ) => Effect.Effect<
    (
      request?: MacVerifyRequest,
    ) => Effect.Effect<
      kms.MacVerifyResponse,
      kms.MacVerifyProjectsLocationsKeyRingsCryptoKeysCryptoKeyVersionsError,
      RuntimeContext
    >
  >
> {}

export const MacVerify = Binding.Service<MacVerify>("GCP.KMS.MacVerify");
