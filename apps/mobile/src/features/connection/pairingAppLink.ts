import type { NavigationState, PartialState } from "@react-navigation/native";
import { parseY3ConnectUrl } from "@t3tools/contracts/y3Connect";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { buildPairingUrl, parsePairingUrl } from "./pairing";

import { findLinkedRoute, updateLinkedRoute } from "../../lib/appLinking";

export const PAIRING_APP_LINK_PATH = "pair";
export const PAIRING_APP_LINK_ROUTE = "PairingAppLink";
const pairingRoutes = [PAIRING_APP_LINK_ROUTE];

let nextInvitationId = 0;
// Credentials live only in memory, never in navigation state or a route/component key.
let invitation: { readonly id: number; readonly url: string; opened: boolean } | undefined;

function canonicalPairingUrl(value: string) {
  if (!/^https?:\/\//iu.test(value) || value !== value.trim()) return undefined;
  try {
    const { host, code } = parsePairingUrl(value);
    return code ? { host, pairingUrl: buildPairingUrl(host, code) } : undefined;
  } catch {
    return undefined;
  }
}

/** Wrap a universal pairing link before navigation strips the domain and normalizes the path. */
export function wrapUniversalPairingLink(value: string, prefixes: ReadonlyArray<string>): string {
  if (!/^https?:\/\//iu.test(value)) return value;
  try {
    const { url, path } = parseY3ConnectUrl(value);
    if (!prefixes.some((prefix) => prefix === url.origin || prefix === `${url.origin}/`)) {
      return value;
    }
    const hasToken =
      url.searchParams.has("token") || new URLSearchParams(url.hash.slice(1)).has("token");
    if (
      (path.kind !== "invalid" &&
        path.relativePath === "/pair" &&
        (path.kind === "scoped" || hasToken)) ||
      (path.kind !== "root" && (hasToken || url.pathname.endsWith("/pair")))
    ) {
      return buildPairingAppLink(value);
    }
  } catch {
    // Non-URL inputs are not universal links.
  }
  return value;
}

export function resolvePairingAppLinkInvitation(id: unknown) {
  if (invitation === undefined || invitation.id !== id) return null;
  const target = canonicalPairingUrl(invitation.url);
  return target === undefined ? null : { id: invitation.id, ...target };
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
  invitation = target && { id: ++nextInvitationId, url: target.pairingUrl, opened: false };
  return {
    pairing: true,
    state: updateLinkedRoute(state, pairingRoutes, (route) => ({
      ...route,
      path: PAIRING_APP_LINK_PATH,
      params: { invitationId: invitation?.id ?? null },
    })),
  };
}
