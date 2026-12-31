import { createRelaySessionRestore } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

/**
 * Clerk loads well after the saved machines have answered. Without the account, each of their
 * first connects failed and started over once it was there.
 */
export const relaySessionRestore = createRelaySessionRestore(appAtomRegistry, {
  get: () => SecureStore.getItem(RELAY_ACCOUNT_KEY),
  set: (accountId) => SecureStore.setItem(RELAY_ACCOUNT_KEY, accountId),
  remove: () => {
    void SecureStore.deleteItemAsync(RELAY_ACCOUNT_KEY).catch(() => {});
  },
});
