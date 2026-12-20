import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function formatContextWindowCompactionMessage(
  autoCompactThreshold?: number | null,
  resolve: MessageResolver = mSource,
  locale?: string,
): string {
  if (typeof autoCompactThreshold === "number" && autoCompactThreshold > 0) {
    return resolve(
      msg`Compacts automatically at about ${{ tokens: autoCompactThreshold.toLocaleString(locale) }} tokens.`,
    );
  }
  return resolve(msg("Context compacts automatically when needed."));
}
