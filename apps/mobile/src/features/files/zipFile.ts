import { mSource, msg, plural, part as gtPart } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function zipDownloadTimeLeft(
  input: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly elapsedMs: number;
  },
  resolve: MessageResolver = mSource,
) {
  if (input.receivedBytes <= 0 || input.totalBytes <= input.receivedBytes || input.elapsedMs < 1000)
    return null;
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
