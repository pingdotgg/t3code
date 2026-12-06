import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { getNitroCloudConfig } from "../cloud/config.ts";
import { makeLoadOrCreateProofKey } from "../cloud/dpop.ts";
import { t3Platform } from "../platform/native.ts";

// The Keychain-backed key reports as "expo-secure-store", the only native store the contract names.
const layerDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: Effect.suspend(() => makeLoadOrCreateProofKey(t3Platform())),
});

export const layer = ManagedRelay.layer({
  relayUrl: getNitroCloudConfig()?.relayUrl ?? "",
  clientId: RelayMobileClientId,
}).pipe(Layer.provideMerge(layerDpopSigner));
