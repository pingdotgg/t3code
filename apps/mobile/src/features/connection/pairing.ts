import { readMobilePairingPayload } from "@t3tools/client-runtime/mobile-pairing";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

export { buildPairingUrl, parsePairingUrl } from "@t3tools/client-runtime/mobile-pairing";

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Scanned QR code did not contain a pairing URL.")];
  }
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const url = readMobilePairingPayload(payload);
  if (!url) throw new PairingQrPayloadEmptyError({});
  return url;
}
