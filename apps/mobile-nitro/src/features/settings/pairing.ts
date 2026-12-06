import { normalizeHttpBaseUrl } from "@t3tools/shared/advertisedEndpoint";
import { readPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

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

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;
  try {
    const url = new URL(h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = new URLSearchParams([["token", c]]).toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

export function parsePairingUrl(url: string): { host: string; code: string } {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };
  const value = readPairingAppLink(trimmed) ?? trimmed;
  try {
    const pairing = resolveRemotePairingTarget({ pairingUrl: value });
    return { host: pairing.httpBaseUrl.replace(/\/$/u, ""), code: pairing.credential };
  } catch {
    try {
      return { host: normalizeHttpBaseUrl(value).replace(/\/$/u, ""), code: "" };
    } catch {
      return { host: trimmed, code: "" };
    }
  }
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  return readPairingAppLink(trimmed) ?? trimmed;
}
