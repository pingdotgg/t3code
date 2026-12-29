import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerManagedRelay as layerTeamRelayManagedRelay } from "@t3tools/client-runtime/team-relay-account";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RELAY_URL, TEAM_RELAY_CONFIG } from "../cloud/config.ts";
import { makeLoadOrCreateProofKey } from "../cloud/dpop.ts";
import { getTeamRelayAccount, notifyTeamRelayKeyInactive } from "../cloud/teamRelayStore.ts";
import { t3Platform } from "../platform/native.ts";

// The Keychain-backed key reports as "expo-secure-store", the only native store the contract names.
const layerDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: Effect.suspend(() => makeLoadOrCreateProofKey(t3Platform())),
});

export const layer = (
  TEAM_RELAY_CONFIG !== null
    ? layerTeamRelayManagedRelay({
        relayUrl: TEAM_RELAY_CONFIG.relayUrl,
        account: Effect.sync(getTeamRelayAccount),
        onInactive: (account) => Effect.sync(() => notifyTeamRelayKeyInactive(account)),
      })
    : ManagedRelay.layer({
        relayUrl: RELAY_URL,
        clientId: RelayMobileClientId,
      })
).pipe(Layer.provideMerge(layerDpopSigner));
