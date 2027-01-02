import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { createRelaySessionRestore } from "@t3tools/client-runtime/relay";

import { t3Platform } from "../platform/native.ts";
import { markPerf } from "../platform/startupTrace.ts";
import { appAtomRegistry } from "./registry.ts";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

const session = createRelaySessionRestore(appAtomRegistry, {
  get: () => t3Platform().getSecureItem(RELAY_ACCOUNT_KEY),
  set: (accountId) => t3Platform().setSecureItem(RELAY_ACCOUNT_KEY, accountId),
  remove: () => t3Platform().removeSecureItem(RELAY_ACCOUNT_KEY),
});

export function restoreRelaySession(entries: Iterable<ConnectionCatalogEntry>): void {
  if (session.restore(entries)) markPerf("relay-session-active");
}

export const rememberRelayAccount = session.remember;
export const forgetRelayAccount = session.forget;
