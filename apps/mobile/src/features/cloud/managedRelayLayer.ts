import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerManagedRelay as layerTeamRelayManagedRelay } from "@t3tools/client-runtime/team-relay-account";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";
import { managedRelayAccessTokenStore } from "./managedRelayTokenStore";
import { getTeamRelayAccount, notifyTeamRelayKeyInactive } from "./teamRelayAccountStore";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({
    relayUrl,
    clientId: RelayMobileClientId,
    accessTokenStore: managedRelayAccessTokenStore,
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));

export const layerTeamRelay = (relayUrl: string) =>
  layerTeamRelayManagedRelay({
    relayUrl,
    account: Effect.sync(getTeamRelayAccount),
    onInactive: (account) => Effect.sync(() => notifyTeamRelayKeyInactive(account)),
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
