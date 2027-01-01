import {
  DpopProof,
  makeManagedRelayAccessTokenStore,
  ManagedRelay,
} from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RELAY_URL } from "../cloud/config.ts";
import { makeLoadOrCreateProofKey } from "../cloud/dpop.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";

// The Keychain-backed key reports as "expo-secure-store", the only native store the contract names.
const layerDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: Effect.suspend(() => makeLoadOrCreateProofKey(t3Platform())),
});

/** Same item as the React Native app, so the format stays interchangeable. */
const RELAY_TOKENS_KEY = "t3code.cloud.relay-access-tokens";

const accessTokenStore = makeManagedRelayAccessTokenStore({
  key: RELAY_TOKENS_KEY,
  get: async () => t3Platform().getSecureItem(RELAY_TOKENS_KEY) ?? null,
  set: async (value) => t3Platform().setSecureItem(RELAY_TOKENS_KEY, value),
  remove: async () => t3Platform().removeSecureItem(RELAY_TOKENS_KEY),
});

export const layer = ManagedRelay.layer({
  relayUrl: RELAY_URL,
  clientId: RelayMobileClientId,
  accessTokenStore,
  appState: { current: currentAppState, onChange: onAppStateChange },
}).pipe(Layer.provideMerge(layerDpopSigner));
