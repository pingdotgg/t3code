import { readMobilePairingPayload } from "@t3tools/client-runtime/mobile-pairing";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

export { buildPairingUrl, parsePairingUrl } from "@t3tools/client-runtime/mobile-pairing";

export function extractPairingUrlFromQrPayload(payload: string): string {
  const url = readMobilePairingPayload(payload);
  if (!url) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  return url;
}
