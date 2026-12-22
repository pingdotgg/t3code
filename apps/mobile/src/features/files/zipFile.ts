import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export function zipDownloadTimeLeft(
  input: {
    readonly receivedBytes: number;
    readonly totalBytes: number;
    readonly elapsedMs: number;
  },
  resolve: MessageResolver = m,
) {
  if (input.receivedBytes <= 0 || input.totalBytes <= input.receivedBytes || input.elapsedMs < 1000)
    return null;
  const seconds = Math.ceil(
    ((input.totalBytes - input.receivedBytes) * input.elapsedMs) / input.receivedBytes / 1000,
  );
  return seconds < 60
    ? resolve(
        msg(
          "{seconds, plural, one {About {seconds} second left} other {About {seconds} seconds left}}",
          { seconds },
        ),
      )
    : resolve(
        msg(
          "{minutes, plural, one {About {minutes} minute left} other {About {minutes} minutes left}}",
          { minutes: Math.ceil(seconds / 60) },
        ),
      );
}
