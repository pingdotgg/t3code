import * as kms from "@distilled.cloud/gcp/cloudkms_v1";
import * as Layer from "effect/Layer";
import { makeCryptoKeyVersionHttpBinding } from "./BindingHttp.ts";
import { MacVerify } from "./MacVerify.ts";

/**
 * HTTP implementation of {@link MacVerify}.
 *
 * @layer
 * @provides GCP.KMS.MacVerify
 */
export const MacVerifyHttp = Layer.effect(
  MacVerify,
  makeCryptoKeyVersionHttpBinding({
    tag: "GCP.KMS.MacVerify",
    iam: { role: "roles/cloudkms.verifier", on: "kms.cryptoKey" },
    operation: kms.macVerifyProjectsLocationsKeyRingsCryptoKeysCryptoKeyVersions,
  }),
);
