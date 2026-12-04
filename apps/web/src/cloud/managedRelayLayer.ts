import { DpopProof } from "@t3tools/client-runtime/relay";

import { loadOrCreateProofKey } from "./dpop";

/** This browser's DPoP key, kept in IndexedDB. */
export const layer = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});
