import { buildHostedPairingUrl } from "../../hostedPairing";
import { PAIR_BROWSER_EXTRA_LINK_PARAM, setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

/** A page the browser extension pairs from; unlike `/pair`, it never signs this browser in. */
export function resolveBrowserExtensionPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair-browser";
  return setPairingTokenOnUrl(url, credential).toString();
}

/** Adds pairing links for other environments to a `/pair-browser` page, for the extension to pair with each too. */
export function addBrowserExtensionExtraLinks(
  pageUrl: string,
  links: ReadonlyArray<string>,
): string {
  const url = new URL(pageUrl);
  const params = new URLSearchParams(url.hash.slice(1));
  for (const link of links) params.append(PAIR_BROWSER_EXTRA_LINK_PARAM, link);
  url.hash = params.toString();
  return url.toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
