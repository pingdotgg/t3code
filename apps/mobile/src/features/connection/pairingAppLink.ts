import type { NavigationState, PartialState } from "@react-navigation/native";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

import { updateLinkedRoute } from "../../lib/appLinking";

export const PAIRING_APP_LINK_PATH = "pair";
export const PAIRING_APP_LINK_ROUTE = "PairingAppLink";

function httpUrl(value: string): URL | undefined {
  if (!/^https?:\/\//i.test(value) || /[\\\s]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname ? url : undefined;
  } catch {
    return undefined;
  }
}

function parsePairingRequest(search: string): { host: string; pairingUrl: string } | undefined {
  const [value, ...duplicates] = new URLSearchParams(search).getAll("pairingUrl");
  if (!value || duplicates.length > 0) return undefined;
  const link = httpUrl(value);
  if (!link || (link.pathname !== "/pair" && link.pathname !== "/")) return undefined;

  const hosts = link.searchParams.getAll("host");
  const host = hosts.length === 0 ? link : hosts.length === 1 ? httpUrl(hosts[0]!) : undefined;
  if (!host || (hosts.length > 0 && (host.pathname !== "/" || host.search || host.hash))) {
    return undefined;
  }
  const [token, ...extraTokens] = [
    ...new URLSearchParams(link.hash.slice(1)).getAll("token"),
    ...link.searchParams.getAll("token"),
  ];
  if (!token || /[\s\p{Cc}]/u.test(token) || extraTokens.length > 0) return undefined;

  return {
    host: host.origin,
    pairingUrl: setPairingTokenOnUrl(new URL(host.origin), token).href,
  };
}

export function pairingAppLinkState(
  path: string,
  getState: (path: string) => PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const match = /^\/*pair\/?(?:\?([^#]*))?(#.*)?$/.exec(path);
  if (!match) return undefined;
  const target = match[2] === undefined ? parsePairingRequest(match[1] ?? "") : undefined;
  // Parse only the route name: React Navigation records the input path on the route.
  return updateLinkedRoute(getState(PAIRING_APP_LINK_PATH), [PAIRING_APP_LINK_ROUTE], (route) => ({
    ...route,
    ...(target === undefined ? {} : { params: target }),
  }));
}
