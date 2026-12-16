import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

const isConnectionTransientError = Schema.is(ConnectionTransientError);

// macOS can keep denying after a restart while the switch shows On; cycling it restores access.
export const MAC_LOCAL_NETWORK_PRIVACY_HINT = msg(
  "macOS may be blocking T3 Code from your local network. Turn on T3 Code in System Settings → Privacy & Security → Local Network. If it is already on, turn it off and on again.",
);

const isLocalNetworkAddress = (httpBaseUrl: string): boolean => {
  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(httpBaseUrl).hostname);
  } catch {
    return false;
  }
  return (
    isPrivateNetworkHost(hostname) &&
    !isLocalLoopbackHost(hostname) &&
    !hostname.endsWith(".localhost") &&
    !isTailnetHost(hostname) &&
    !isSharedAddressSpaceHost(hostname)
  );
};

/**
 * macOS Local Network privacy drops a denied app's LAN connections before any response, and
 * Chromium's fetch reports that only as a transport error, so the address is all there is to go on.
 */
export function mayBeBlockedByMacLocalNetworkPrivacy(input: {
  readonly error: unknown;
  /** The direct addresses that were tried. */
  readonly httpBaseUrls: ReadonlyArray<string>;
  readonly isDesktop: boolean;
  readonly platform: string;
}): boolean {
  if (!input.isDesktop || !isMacPlatform(input.platform)) return false;
  if (!isConnectionTransientError(input.error)) return false;
  if (input.error.reason !== "network" || input.error.via === "relay") return false;
  return input.httpBaseUrls.some(isLocalNetworkAddress);
}

/** The address a pairing input reaches, or none when it does not resolve. */
export function pairingHttpBaseUrls(input: {
  readonly host: string;
  readonly pairingCode: string;
}): ReadonlyArray<string> {
  try {
    return [resolveRemotePairingTarget(input).httpBaseUrl];
  } catch {
    return [];
  }
}
