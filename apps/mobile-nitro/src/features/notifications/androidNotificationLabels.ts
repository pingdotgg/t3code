import { androidAgentNotificationLabels } from "@t3tools/client-runtime/android-agent-notifications";
import { Platform } from "nitro-ui-core";

import type { MessageResolver } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";

const AGENT_NOTIFICATION_LABELS_FILE = "agent-notification-labels.json";

/** Writes localized notification copy where the Android FCM handler reads it. */
export async function writeAndroidAgentNotificationLabels(resolve: MessageResolver): Promise<void> {
  if (Platform.OS !== "android") return;
  await t3Platform().writeDocumentFile(
    AGENT_NOTIFICATION_LABELS_FILE,
    JSON.stringify(androidAgentNotificationLabels(resolve)),
  );
}
