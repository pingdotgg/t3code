import { androidAgentNotificationLabels } from "@t3tools/client-runtime/android-agent-notifications";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { whenLaunchSettled } from "../../platform/startupTrace.ts";

// T3NotificationLabels.kt reads this file when a push arrives while the app is closed.
const LABELS_FILE = "agent-notification-labels.json";

let writes: Promise<void> = Promise.resolve();

/** Stores notification copy in the current language, after any earlier write. */
export function syncAndroidAgentNotificationLabels(): void {
  if (Platform.OS !== "android") return;
  writes = writes
    .then(whenLaunchSettled)
    .then(() =>
      t3Platform().writeDocumentFile(
        LABELS_FILE,
        JSON.stringify(androidAgentNotificationLabels(m)),
      ),
    )
    // Without the copy, notifications stay in the last stored language or English.
    .catch(() => undefined);
}
