import { parseY3ConnectUrl } from "@t3tools/contracts/y3Connect";
import { normalizeHttpBaseUrl } from "@t3tools/shared/advertisedEndpoint";
import { readPairingAppLink, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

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

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return m(msg("Scanned QR code did not contain a pairing URL."));
  }
}

function invalidPairingLink() {
  return new Error(m(msg("Invalid pairing link.")));
}

function readPairingAddress(value: string) {
  if (!/^https?:\/\/[^/]/iu.test(value) || /[\\\s\p{Cc}]/u.test(value)) {
    throw invalidPairingLink();
  }
  const { url, path } = parseY3ConnectUrl(value);
  if (url.username || url.password || path.kind === "invalid") throw invalidPairingLink();
  return { url, path };
}

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  const address = h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`;
  try {
    readPairingAddress(address);
    const base = normalizeHttpBaseUrl(address);
    // The code goes to the address shown, so a query cannot name another destination.
    return c ? setPairingTokenOnUrl(new URL(base), c).href : base;
  } catch {
    throw invalidPairingLink();
  }
}

export function parsePairingUrl(input: string): { host: string; code: string } {
  const raw = input.trim();
  const value = readPairingAppLink(raw) ?? raw;
  if (!value.includes("://")) return { host: value, code: "" };

  try {
    const { url, path } = readPairingAddress(value);
    if (path.relativePath !== "/" && path.relativePath !== "/pair") throw invalidPairingLink();
    const hosts = url.searchParams.getAll("host");
    const tokens = [
      ...new URLSearchParams(url.hash.slice(1)).getAll("token"),
      ...url.searchParams.getAll("token"),
    ];
    const code = tokens[0] ?? "";
    if (tokens.length > 1 || (tokens.length === 1 && (!code || /[\s\p{Cc}]/u.test(code)))) {
      throw invalidPairingLink();
    }
    const address = hosts[0] ?? value;
    if (hosts.length > 0) {
      if (hosts.length !== 1 || path.kind !== "root" || !code) throw invalidPairingLink();
      const target = readPairingAddress(address);
      if (target.url.search || target.url.hash || target.path.relativePath !== "/") {
        throw invalidPairingLink();
      }
    }
    return { host: normalizeHttpBaseUrl(address).replace(/\/$/u, ""), code };
  } catch {
    throw invalidPairingLink();
  }
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }

  const pairingUrl = readPairingAppLink(trimmed) ?? trimmed;
  if (!parsePairingUrl(pairingUrl).code) throw invalidPairingLink();
  return pairingUrl;
}
