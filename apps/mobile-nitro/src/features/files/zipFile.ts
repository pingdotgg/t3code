import { msg, part as gtPart, plural } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";

export function zipDownloadTimeLeft(
  input: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly elapsedMs: number;
  },
  resolve: MessageResolver = m,
) {
  if (
    input.receivedBytes <= 0 ||
    input.totalBytes <= input.receivedBytes ||
    input.elapsedMs < 1000
  ) {
    return null;
  }
  const seconds = Math.ceil(
    ((input.totalBytes - input.receivedBytes) * input.elapsedMs) / input.receivedBytes / 1000,
  );
  return seconds < 60
    ? resolve(
        msg`${plural(
          { seconds },
          {
            one: gtPart`About ${{ seconds }} second left`,
            other: gtPart`About ${{ seconds }} seconds left`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { minutes: Math.ceil(seconds / 60) },
          {
            one: gtPart`About ${{ minutes: Math.ceil(seconds / 60) }} minute left`,
            other: gtPart`About ${{ minutes: Math.ceil(seconds / 60) }} minutes left`,
          },
        )}`,
      );
}

export function isZipFile(file: { readonly name: string; readonly mimeType?: string }) {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  return (
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    file.name.toLowerCase().endsWith(".zip")
  );
}
