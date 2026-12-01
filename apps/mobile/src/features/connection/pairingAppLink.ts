import type { NavigationState, PartialState } from "@react-navigation/native";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

import { findLinkedRoute, updateLinkedRoute } from "../../lib/appLinking";

export const PAIRING_APP_LINK_PATH = "pair";
export const PAIRING_APP_LINK_ROUTE = "PairingAppLink";
const pairingRoutes = [PAIRING_APP_LINK_ROUTE];

let nextInvitationId = 0;
// Credentials live only in memory, never in navigation state or a route/component key.
let invitation: { readonly id: number; readonly url: string; opened: boolean } | undefined;

function httpUrl(value: string): URL | undefined {
  if (!/^https?:\/\//i.test(value) || /[\\\s\p{Cc}]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.hostname ? url : undefined;
  } catch {
    return undefined;
  }
}

function canonicalPairingUrl(value: string): URL | undefined {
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
  return setPairingTokenOnUrl(new URL(host.origin), token);
}

export function resolvePairingAppLinkInvitation(id: unknown) {
  if (invitation === undefined || invitation.id !== id) return null;
  const target = canonicalPairingUrl(invitation.url);
  return target === undefined
    ? null
    : { id: invitation.id, host: target.origin, pairingUrl: target.href };
}

export function isCurrentPairingAppLinkInvitation(id: number): boolean {
  return invitation?.id === id;
}

export function trackPairingAppLinkNavigation(state: NavigationState | undefined): void {
  if (invitation === undefined) return;
  const route = state?.routes[state.index];
  if (
    route?.name === PAIRING_APP_LINK_ROUTE &&
    (route.params as { invitationId?: number } | undefined)?.invitationId === invitation.id
  ) {
    invitation.opened = true;
  } else if (invitation.opened) {
    invitation = undefined;
  }
}

export function parsePairingAppLinkNavigation(
  path: string,
  getState: (path: string) => PartialState<NavigationState> | undefined,
) {
  const match = /^\/*pair\/?(?:\?([^#]*))?(#.*)?$/.exec(path);
  // React Navigation normalizes path spellings and copies the raw query into params and path.
  const state = getState(match ? PAIRING_APP_LINK_PATH : path);
  if (!findLinkedRoute(state, pairingRoutes)) return { state, pairing: false };

  const values = new URLSearchParams(match?.[1] ?? "").getAll("pairingUrl");
  const target =
    match && match[2] === undefined && values.length === 1
      ? canonicalPairingUrl(values[0]!)
      : undefined;
  invitation = target && { id: ++nextInvitationId, url: target.href, opened: false };
  return {
    pairing: true,
    state: updateLinkedRoute(state, pairingRoutes, (route) => ({
      ...route,
      path: PAIRING_APP_LINK_PATH,
      params: { invitationId: invitation?.id ?? null },
    })),
  };
}
