// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- Native discovery and confirmation callbacks run outside the Effect runtime and cancel on navigation.
import {
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  TAILSCALE_PAIRING_CONFIRMATION,
  TAILSCALE_PAIRING_PATH,
} from "@t3tools/contracts/auth";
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

// A service on the LAN can say anything. Only a complete, ASCII MagicDNS name and
// its SRV port can become a suggestion. Never use the instance name or an advertised URL.
const MAGIC_DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net\.?$/i;

export function nearbyPairingOrigin(host: string, port: number) {
  if (typeof host !== "string" || host.length > 253 || !MAGIC_DNS_NAME.test(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const name = host.toLowerCase().replace(/\.$/, "");
  return `https://${name}${port === 443 ? "" : `:${port}`}`;
}

export function tailscalePairingOrigin(input: string) {
  const match = /^(?:https:\/\/)?([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(input.trim());
  return match?.[1] ? nearbyPairingOrigin(match[1], Number(match[2] ?? 443)) : null;
}

/** Only call after the user confirms this exact host. A successful request spends one slot. */
export async function requestTailscalePairing(
  host: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const origin = tailscalePairingOrigin(host);
  if (!origin || signal?.aborted) return null;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 12_000);
  try {
    const response = await fetch(origin + TAILSCALE_PAIRING_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      redirect: "error",
      body: TAILSCALE_PAIRING_CONFIRMATION,
      signal: controller.signal,
    });
    if (
      !response.ok ||
      response.redirected ||
      (response.url && response.url !== origin + TAILSCALE_PAIRING_PATH)
    ) {
      return null;
    }
    const code = await response.text();
    return !controller.signal.aborted &&
      code.length === PAIRING_CODE_LENGTH &&
      Array.from(code).every((character) => PAIRING_CODE_ALPHABET.includes(character))
      ? code
      : null;
  } catch {
    return null;
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timeout);
  }
}

type DiscoverPairingServices = (
  found: (host: string, port: number) => void,
) => (() => void) | undefined;

export function browseNearbyPairingHosts(
  discover: DiscoverPairingServices,
  update: (origins: readonly string[] | null) => void,
) {
  const origins = new Set<string>();
  let active = true;
  update(null);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = discover((host, port) => {
      if (!active || origins.size >= 5) return;
      const origin = nearbyPairingOrigin(host, port);
      if (!origin || origins.has(origin)) return;
      origins.add(origin);
      update([...origins]);
    });
  } catch {
    // A build without the native browser still supports QR and manual pairing.
  }
  if (!unsubscribe) {
    active = false;
    update([]);
    return;
  }
  const stop = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    unsubscribe?.();
  };
  const timer = setTimeout(() => {
    stop();
    if (origins.size === 0) update([]);
  }, 5_000);
  return stop;
}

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
