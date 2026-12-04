import { DpopProof } from "@t3tools/client-runtime/relay";

import { loadOrCreateProofKey } from "./dpop";

/** This device's DPoP key, kept in SecureStore. */
export const layer = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: loadOrCreateProofKey(),
});
