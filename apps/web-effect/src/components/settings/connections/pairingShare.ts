import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

import { readUiState, UpdateUiState } from "../../../lib/appsWebUiState.ts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

// Port of apps/web's pairing URL rules (pairingUrls.ts, hostedPairing.ts and the endpoint helpers
// in ConnectionsSettings.logic.ts): which URL a pairing link is shared as, per endpoint.

const hostedAppUrl = () =>
  (import.meta.env.VITE_HOSTED_APP_URL as string | undefined)?.trim() || DEFAULT_HOSTED_APP_URL;

const desktopPairingUrl = (endpointUrl: string, credential: string) => {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
};

/** The hosted app's pairing link for an https backend, which needs no install; else null. */
export const hostedPairingUrl = (endpointUrl: string, credential: string): string | null => {
  if (new URL(endpointUrl).protocol !== "https:") return null;
  const url = new URL("/pair", hostedAppUrl());
  url.searchParams.set("host", endpointUrl);
  return setPairingTokenOnUrl(url, credential).toString();
};

export const isHostedAppPairingUrl = (value: string) => {
  const url = URL.parse(value);
  return url !== null && url.pathname === "/pair" && url.searchParams.has("host");
};

/** This page's own pairing URL; a loopback page or the desktop's app:// one no device can open. */
export const currentOriginPairingUrl = (credential: string, href: string): string | null => {
  const url = new URL("/pair", href);
  // Every `.localhost` name resolves to loopback (RFC 6761), so it names the scanning device.
  // WHATWG URL serializes IPv4-mapped IPv6 loopback (127.0.0.0/8) and wildcard (0.0.0.0) in hex.
  return (url.protocol !== "http:" && url.protocol !== "https:") ||
    isLocalLoopbackHost(url.hostname) ||
    isWildcardHost(url.hostname) ||
    /(?:^|\.)localhost\.?$/u.test(url.hostname) ||
    /^\[::ffff:(?:7f[\da-f]{2}:|0:0\]$)/u.test(url.hostname)
    ? null
    : setPairingTokenOnUrl(url, credential).toString();
};

const endpointPairingUrl = (endpoint: AdvertisedEndpoint, credential: string) =>
  (endpoint.compatibility.hostedHttpsApp === "compatible"
    ? hostedPairingUrl(endpoint.httpBaseUrl, credential)
    : null) ?? desktopPairingUrl(endpoint.httpBaseUrl, credential);

/** apps/web's endpointDefaultPreferenceKey: VPN addresses by id, the rest by kind. */
export const endpointKey = (endpoint: AdvertisedEndpoint) => {
  if (endpoint.id.startsWith("desktop-loopback:")) return "desktop-core:loopback:http";
  if (endpoint.id.startsWith("desktop-lan:")) return "desktop-core:lan:http";
  if (endpoint.id.startsWith("tailscale-ip:")) return "tailscale:ip:http";
  if (endpoint.id.startsWith("vpn-ip:")) return endpoint.id;
  if (endpoint.id.startsWith("tailscale-magicdns:")) return "tailscale:magicdns:https";
  const scheme = URL.parse(endpoint.httpBaseUrl)?.protocol.replace(/:$/u, "") ?? "unknown";
  return `${endpoint.provider.id}:${endpoint.reachability}:${scheme}:${endpoint.label}`;
};

/** The endpoint picked as default under Network access, kept on this device as apps/web's UI state. */
export const defaultEndpointKey = {
  read: () => readUiState().defaultAdvertisedEndpointKey,
  save: (key: string | null) => UpdateUiState.make({ change: { _tag: "SetDefaultEndpoint", key } }),
};

/** apps/web's selectPairingEndpoint: the saved default, else the advertised one, else a LAN one. */
export const selectPairingEndpoint = (
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
  saved: string | null = null,
) => {
  const available = endpoints.filter((endpoint) => endpoint.status !== "unavailable");
  return (
    (saved === null ? undefined : available.find((endpoint) => endpointKey(endpoint) === saved)) ??
    available.find((endpoint) => endpoint.isDefault) ??
    available.find((endpoint) => endpoint.reachability !== "loopback") ??
    available.find((endpoint) => endpoint.compatibility.hostedHttpsApp === "compatible") ??
    null
  );
};

const shareHint = (endpoint: AdvertisedEndpoint, url: string, m: M) => {
  if (isHostedAppPairingUrl(url)) return m(msg("Opens the hosted app, no install needed"));
  switch (endpoint.reachability) {
    case "lan":
      return m(msg("Devices on the same network"));
    case "private-network":
      return m(msg("Devices on your private network"));
    case "public":
      return m(msg("Reachable from anywhere"));
    case "loopback":
      return m(msg("Clients on this machine"));
  }
};

export interface PairingShareOption {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly detail: string;
  /** A loopback link would make the scanning device dial itself. */
  readonly qrShareable: boolean;
}

export interface PairingShare {
  /** The URL the link is shared as, or null when only the code can be shared. */
  readonly url: string | null;
  /** The endpoints to pick from ("Reach this machine via"). */
  readonly options: ReadonlyArray<PairingShareOption>;
}

/** apps/web's PairingLinkListRow URL choice for one credential. */
export const pairingShare = (input: {
  readonly credential: string;
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  /** The desktop backend's exposure URL, when it has one. */
  readonly endpointUrl: string | null;
  /** Whether this page is served by the environment the link pairs with. */
  readonly servedByEnvironment: boolean;
  /** The default endpoint picked under Network access. */
  readonly defaultKey?: string | null;
  readonly href: string;
  readonly m: M;
}): PairingShare => {
  const { credential } = input;
  const options = input.endpoints
    .filter((endpoint) => endpoint.status !== "unavailable")
    .map((endpoint) => {
      const url = endpointPairingUrl(endpoint, credential);
      return {
        id: endpoint.id,
        label: endpoint.label,
        url,
        detail: shareHint(endpoint, url, input.m),
        qrShareable: endpoint.reachability !== "loopback",
      };
    });
  const endpoint = selectPairingEndpoint(input.endpoints, input.defaultKey ?? null);
  const url =
    (endpoint === null ? null : endpointPairingUrl(endpoint, credential)) ??
    (input.endpointUrl !== null && input.endpointUrl !== ""
      ? (hostedPairingUrl(input.endpointUrl, credential) ??
        desktopPairingUrl(input.endpointUrl, credential))
      : input.servedByEnvironment
        ? currentOriginPairingUrl(credential, input.href)
        : null);
  return { url, options };
};

/** The picked endpoint, else the first that can be scanned, else the first. */
export const selectedShareOption = (
  options: ReadonlyArray<PairingShareOption>,
  picked: string | null,
) =>
  (picked === null ? undefined : options.find((option) => option.id === picked)) ??
  options.find((option) => option.qrShareable) ??
  options[0] ??
  null;
