import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export function mobileClientUpdatedAtLabel(
  updatedAt: Date | string,
  locale: string | undefined,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
): string {
  const date = new Date(updatedAt);
  return Number.isNaN(date.getTime())
    ? resolve(msg("Update time unavailable"))
    : resolve(
        msg`Updated ${{
          date: new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "short",
            ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
          }).format(date),
        }}`,
      );
}
