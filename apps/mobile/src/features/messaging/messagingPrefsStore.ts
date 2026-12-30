import { useAtomValue } from "@effect/atom-react";
import {
  MESSAGING_PREFS_FILE,
  createMessagingPrefsStore,
} from "@t3tools/client-runtime/state/team-relay-messaging-prefs";
import * as Exit from "effect/Exit";
import { File, Paths } from "expo-file-system";
import * as Notifications from "expo-notifications";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";

const store = createMessagingPrefsStore(appAtomRegistry, {
  read: () => {
    try {
      const file = new File(Paths.document, MESSAGING_PREFS_FILE);
      return file.exists ? file.textSync() : null;
    } catch {
      return null;
    }
  },
  write: async (json) => {
    const file = new File(Paths.document, MESSAGING_PREFS_FILE);
    file.create({ intermediates: true, overwrite: true });
    file.write(json);
  },
  scheduleReminder: async ({ id, environmentId, reminder, title, body }) => {
    const permission = await runtime.runPromiseExit(requestAgentNotificationPermission);
    if (Exit.isFailure(permission) || permission.value.type !== "granted") return false;
    try {
      await Notifications.scheduleNotificationAsync({
        identifier: id,
        content: {
          title,
          body,
          data: { environmentId, conversationKey: reminder.conversationKey },
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: new Date(reminder.remindAt),
        },
      });
      return true;
    } catch {
      return false;
    }
  },
  cancelReminder: (id) => Notifications.cancelScheduledNotificationAsync(id),
});

export const {
  read: readMessagingPrefs,
  setLayout: updatePingLayout,
  setNotifyLevel: updateConversationNotifyLevel,
  toggleMute: flipConversationMute,
  togglePin: flipPinnedConversation,
  toggleSaved: flipSavedMessage,
  remind: remindAboutMessage,
  clear: clearMessagingPrefs,
} = store;

export function useMessagingPrefs() {
  store.load();
  return useAtomValue(store.atom);
}
