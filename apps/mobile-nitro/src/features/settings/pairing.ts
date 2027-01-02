import { E2EE_PIN_LINK_PARAM } from "@t3tools/shared/e2eeTunnel";
import { getPairingPinFromUrl, readHostedPairingRequest } from "@t3tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

// apps/mobile's features/connection/pairing.ts.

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

/** `pin` is the host key a pairing link named; it rides along so the first connect trusts it. */
export function buildPairingUrl(host: string, code: string, pin?: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;
  try {
    const url = new URL(h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    const params = new URLSearchParams([["token", c]]);
    if (pin) params.set(E2EE_PIN_LINK_PARAM, pin);
    url.hash = params.toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

export function parsePairingUrl(url: string): { host: string; code: string; pin?: string } {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };
  try {
    const parsed = new URL(trimmed);
    const hosted = readHostedPairingRequest(parsed);
    if (hosted) {
      return {
        host: hosted.host.replace(/\/$/, ""),
        code: hosted.token,
        ...(hosted.e2eeTunnelPin ? { pin: hosted.e2eeTunnelPin } : {}),
      };
    }
    const hashToken = new URLSearchParams(parsed.hash.slice(1)).get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";
    const pin = getPairingPinFromUrl(parsed);
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code, ...(pin ? { pin } : {}) };
  } catch {
    return { host: trimmed, code: "" };
  }
}

/** The pairing link in a scanned QR code: a mobile deep link's `pairingUrl`, or the text. */
export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  try {
    const url = new URL(trimmed);
    if (MOBILE_PAIRING_DEEP_LINK_PROTOCOLS.has(url.protocol)) {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) return pairingUrl;
    }
  } catch {}
  return trimmed;
}
