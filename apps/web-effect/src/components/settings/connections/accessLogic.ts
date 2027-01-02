import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

import { t3ConnectMcpUrl } from "@t3tools/client-runtime/t3-connect-state";

/**
 * apps/web's LocalEnvironmentMcpUrlRow address: the T3 Connect tunnel's when it is on, else this
 * environment's own, which agents only sign in to over https or loopback.
 */
export const accessMcpUrl = (
  address: string,
  linkState: EnvironmentCloudLinkStateResult | null,
): { readonly url: string; readonly tunnel: boolean } | null => {
  const tunnel = t3ConnectMcpUrl({
    thisMachine: true,
    tunnelHostname: linkState?.tunnelHostname,
    relayEndpoint: undefined,
  });
  if (tunnel !== null) return { url: tunnel, tunnel: true };
  const url = URL.parse("/mcp", address);
  return url !== null && (url.protocol === "https:" || isLocalLoopbackHost(url.hostname))
    ? { url: url.toString(), tunnel: false }
    : null;
};

/** apps/web's togglePairingScopeSelection: terminal:operate keeps terminal:read with it. */
export const togglePairingScope = (
  current: ReadonlyArray<string>,
  scope: string,
  checked: boolean,
): ReadonlyArray<string> => {
  const without = current.filter((entry) => entry !== scope);
  if (!checked) {
    return scope === AuthTerminalReadScope
      ? without.filter((entry) => entry !== AuthTerminalOperateScope)
      : without;
  }
  const next = [...without, scope];
  return scope === AuthTerminalOperateScope && !next.includes(AuthTerminalReadScope)
    ? [...next, AuthTerminalReadScope]
    : next;
};
