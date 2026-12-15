import * as kms from "@distilled.cloud/gcp/cloudkms_v1";
import * as Layer from "effect/Layer";
import { makeCryptoKeyVersionHttpBinding } from "./BindingHttp.ts";
import { MacSign } from "./MacSign.ts";

/**
 * HTTP implementation of {@link MacSign}.
 *
 * @layer
 * @provides GCP.KMS.MacSign
 */
export const MacSignHttp = Layer.effect(
  MacSign,
  makeCryptoKeyVersionHttpBinding({
    tag: "GCP.KMS.MacSign",
    iam: { role: "roles/cloudkms.signer", on: "kms.cryptoKey" },
    operation: kms.macSignProjectsLocationsKeyRingsCryptoKeysCryptoKeyVersions,
  }),
);
