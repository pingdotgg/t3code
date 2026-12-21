import { requestResponseStatus } from "@t3tools/client-runtime/state/thread-requests";
import { useMessages } from "gt-react-native";

import { AppText } from "../../components/ui/AppText";

/** Under a question's or an approval's buttons: why they are off, or why the last answer failed. */
export function RequestStatusLine(props: Parameters<typeof requestResponseStatus>[0]) {
  const status = requestResponseStatus(props, useMessages());
  if (status === null) return null;
  return (
    <AppText
      accessibilityRole={status.failed ? "alert" : undefined}
      accessibilityLiveRegion="polite"
      className={
        status.failed
          ? "font-sans text-sm text-danger-foreground"
          : "font-sans text-xs text-foreground-muted"
      }
    >
      {status.text}
    </AppText>
  );
}
