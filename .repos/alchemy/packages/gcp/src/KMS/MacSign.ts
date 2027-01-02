import type * as kms from "@distilled.cloud/gcp/cloudkms_v1";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { CryptoKeyVersion } from "./CryptoKeyVersion.ts";

export interface MacSignRequest extends kms.MacSignRequest {}

/**
 * Runtime binding for Cloud KMS `cryptoKeyVersions.macSign`.
 *
 * Bind this operation to a {@link CryptoKeyVersion} of a CryptoKey whose
 * purpose is `MAC`, in a Function/Action init phase, and provide
 * {@link MacSignHttp}. A MAC key has no primary version, so the binding is to
 * the version that signs. The host is granted on the version's CryptoKey.
 *
 * ### Signing data with a MAC key
 * **Example:** An HMAC tag over a message
 * ```typescript
 * const macSign = yield* GCP.KMS.MacSign(version);
 * const { mac } = yield* macSign({ data: btoa("hello") });
 * ```
 *
 * @binding
 * @category KMS
 */
export interface MacSign extends Binding.Service<
  MacSign,
  "GCP.KMS.MacSign",
  (
    version: CryptoKeyVersion,
  ) => Effect.Effect<
    (
      request?: MacSignRequest,
    ) => Effect.Effect<
      kms.MacSignResponse,
      kms.MacSignProjectsLocationsKeyRingsCryptoKeysCryptoKeyVersionsError,
      RuntimeContext
    >
  >
> {}

export const MacSign = Binding.Service<MacSign>("GCP.KMS.MacSign");
