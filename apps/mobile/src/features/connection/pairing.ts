import { readHostedPairingRequest } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";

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

export class PairingQrAppDownloadUrlError extends Schema.TaggedError<PairingQrAppDownloadUrlError>()(
  "PairingQrAppDownloadUrlError",
  {},
) {
  override get message(): string {
    return m(msg("You already have the app. Sign in to T3 Connect or scan a pairing QR."));
  }
}

const APP_STORE_APP_ID = "id6787819824";
const ANDROID_PACKAGE_ID = "com.t3tools.t3code";

export function isAppDownloadQrUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return false;
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/u, "").toLowerCase();
    if (
      (host === "t3.codes" || host === "www.t3.codes") &&
      (path === "/mobile" || path === "/download")
    ) {
      return true;
    }
    if (host === "apps.apple.com" && path.includes(`/${APP_STORE_APP_ID}`)) {
      return true;
    }
    if (
      host === "play.google.com" &&
      path === "/store/apps/details" &&
      url.searchParams.get("id") === ANDROID_PACKAGE_ID
    ) {
      return true;
    }
    return false;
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

  try {
    const parsed = new URL(trimmed);
    const hostedPairingRequest = readHostedPairingRequest(parsed);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host.replace(/\/$/, ""),
        code: hostedPairingRequest.token,
      };
    }

    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const hashToken = hashParams.get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";

    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code };
  } catch {
    return { host: trimmed, code: "" };
  }
}

export const isPairingQrAppDownloadUrlError = Schema.is(PairingQrAppDownloadUrlError);

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }
  if (isAppDownloadQrUrl(trimmed)) {
    throw new PairingQrAppDownloadUrlError({});
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === "t3code:") {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) {
        if (isAppDownloadQrUrl(pairingUrl)) {
          throw new PairingQrAppDownloadUrlError({});
        }
        return pairingUrl;
      }
    }
  } catch (error) {
    if (isPairingQrAppDownloadUrlError(error)) {
      throw error;
    }
  }

  return trimmed;
}
