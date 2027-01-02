import { androidAgentNotificationLabels } from "@t3tools/client-runtime/android-agent-notifications";
import { Platform } from "nitro-ui-core";

import type { MessageResolver } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";

const AGENT_NOTIFICATION_LABELS_FILE = "agent-notification-labels.json";

/** Writes localized notification copy where the Android FCM handler reads it. */
async function writeAndroidAgentNotificationLabels(resolve: MessageResolver): Promise<void> {
  await t3Platform().writeDocumentFile(
    AGENT_NOTIFICATION_LABELS_FILE,
    JSON.stringify(androidAgentNotificationLabels(resolve)),
  );
}

// Serialize writes so a slow write for the previous language cannot overwrite the new one.
let pendingWrite = Promise.resolve();

export function syncAndroidAgentNotificationLabels(resolve: MessageResolver): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;

  function publish() {
    pendingWrite = pendingWrite
      .then(() => {
        if (!cancelled) return writeAndroidAgentNotificationLabels(resolve);
      })
      .catch(() => {
        if (cancelled) return;
        timer = setTimeout(publish, delay);
        delay = Math.min(delay * 2, 60_000);
      });
  }

  if (Platform.OS === "android") publish();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
