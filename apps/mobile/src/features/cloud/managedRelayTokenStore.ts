import { makeManagedRelayAccessTokenStore } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

const MANAGED_RELAY_TOKEN_CACHE_KEY = "t3code.cloud.relay-access-tokens";

export const managedRelayAccessTokenStore = makeManagedRelayAccessTokenStore({
  key: MANAGED_RELAY_TOKEN_CACHE_KEY,
  get: () => SecureStore.getItemAsync(MANAGED_RELAY_TOKEN_CACHE_KEY),
  set: (value) => SecureStore.setItemAsync(MANAGED_RELAY_TOKEN_CACHE_KEY, value),
  remove: () => SecureStore.deleteItemAsync(MANAGED_RELAY_TOKEN_CACHE_KEY),
});
