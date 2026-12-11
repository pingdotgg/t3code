export {
  buildPairingUrlFromFields as buildPairingUrl,
  parsePairingUrlToFields as parsePairingUrl,
} from "@t3tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

// apps/mobile's features/connection/pairing.ts.

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";

/** The pairing link in a scanned QR code: a `t3code:` deep link's `pairingUrl`, or the text. */
export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  try {
    const url = new URL(trimmed);
    if (url.protocol === "t3code:") {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) return pairingUrl;
    }
  } catch {}
  return trimmed;
}
