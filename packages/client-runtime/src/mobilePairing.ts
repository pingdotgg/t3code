import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import { getPairingTokenFromUrl, readHostedPairingRequest } from "@t3tools/shared/remote";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";
const MOBILE_PAIRING_DEEP_LINK_PROTOCOLS = new Set([
  "t3code:",
  "t3code-dev:",
  "t3code-preview:",
  "t3nitro:",
  "t3nitro-dev:",
]);

function isIpLiteral(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;

    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

function pairingUrl(host: string) {
  return new URL(host.includes("://") ? host : `${isIpLiteral(host) ? "http" : "https"}://${host}`);
}

/** Only the origin goes to a manual reachability check, never a pasted code or user info. */
export function mobilePairingAddress(host: string) {
  const value = host.trim();
  if (!value) return null;
  try {
    const url = pairingUrl(value);
    if (url.username || url.password || (url.protocol !== "http:" && url.protocol !== "https:")) {
      return null;
    }
    return {
      origin: url.origin,
      // Carrier-grade NAT also uses 100.64/10. Offer setup help without claiming a VPN is up.
      suggestTailscale: isTailnetHost(url.hostname) || isSharedAddressSpaceHost(url.hostname),
    };
  } catch {
    return null;
  }
}

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;

  try {
    const url = pairingUrl(h);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = new URLSearchParams([["token", c]]).toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

export function parsePairingUrl(url: string): { host: string; code: string } {
  const trimmed = readMobilePairingPayload(url);
  if (!trimmed) return { host: "", code: "" };

  try {
    const parsed = new URL(trimmed);
    const hostedPairingRequest = readHostedPairingRequest(parsed);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host.replace(/\/$/, ""),
        code: hostedPairingRequest.token,
      };
    }

    const code = getPairingTokenFromUrl(parsed) ?? "";

    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code };
  } catch {
    return { host: trimmed, code: "" };
  }
}

export function readMobilePairingPayload(payload: string): string {
  const trimmed = payload.trim();
  try {
    const url = new URL(trimmed);
    if (MOBILE_PAIRING_DEEP_LINK_PROTOCOLS.has(url.protocol)) {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) {
        return pairingUrl;
      }
    }
  } catch {}

  return trimmed;
}
