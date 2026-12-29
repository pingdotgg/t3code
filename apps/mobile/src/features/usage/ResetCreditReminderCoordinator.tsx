import { useAtomValue } from "@effect/atom-react";
import {
  type ResetCreditReminderDue,
  resetCreditReminders,
  resetCreditReminderText,
} from "@t3tools/client-runtime/state/usage";
import * as Atom from "effect/reactivity/Atom";
import * as Notifications from "expo-notifications";
import { useMessages } from "gt-react-native";
import { useEffect } from "react";
import { Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import type { MessageResolver } from "../../i18n/messages";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { loadResetCreditReminders, saveResetCreditReminders } from "../../persistence/imperative";
import { environmentPresentations } from "../../state/presentation";

const IDENTIFIER_PREFIX = "reset-credit:";
const CHANNEL_ID = "agent-alerts";

interface ReminderState {
  readonly reminders: ReadonlyArray<ResetCreditReminderDue>;
  /** Null until the catalog loads; else the environments whose credits are not read yet. */
  readonly loading: ReadonlyArray<string> | null;
}

// Provider statuses push every few minutes; only a changed reminder list reschedules.
const reminderStateAtom = Atom.make((get): ReminderState => {
  const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
  return {
    reminders: resetCreditReminders(presentations, Date.now()),
    loading: get(environmentCatalog.catalogValueAtom).isReady
      ? [...presentations].flatMap(([id, { serverConfig }]) => (serverConfig ? [] : [id]))
      : null,
  };
}).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));

// Re-read on foreground, where the user may have just allowed notifications.
const notificationsAllowedAtom = makePermissionStatusAtom({
  label: "mobile:reset-credit-notification-permission",
  initial: false,
  read: () =>
    Platform.OS === "ios" || Platform.OS === "android"
      ? Notifications.getPermissionsAsync().then(
          ({ granted }) => granted,
          () => false,
        )
      : Promise.resolve(false),
});

const environmentIdsOf = (request: Notifications.NotificationRequest): ReadonlyArray<string> => {
  const ids = request.content.data?.environmentIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
};

let syncing: Promise<void> = Promise.resolve();

/** The OS delivers each reminder at its time, so it arrives while the app is closed. */
async function syncReminders({ reminders, loading }: ReminderState, resolve: MessageResolver) {
  const now = Date.now();
  const handled = { ...(await loadResetCreditReminders()) };
  const wanted = new Set(reminders.map((reminder) => IDENTIFIER_PREFIX + reminder.key));
  const pending = new Set<string>();
  for (const request of await Notifications.getAllScheduledNotificationsAsync()) {
    const { identifier } = request;
    if (!identifier.startsWith(IDENTIFIER_PREFIX)) continue;
    if (wanted.has(identifier)) {
      pending.add(identifier);
      continue;
    }
    // A reminder missing while its environment is still loading may come back.
    if (loading === null || environmentIdsOf(request).some((id) => loading.includes(id))) {
      continue;
    }
    await Notifications.cancelScheduledNotificationAsync(identifier);
    delete handled[identifier];
  }
  for (const reminder of reminders) {
    const identifier = IDENTIFIER_PREFIX + reminder.key;
    // A delivered reminder stays handled; a pending one is rebuilt so its copy follows the locale.
    if (handled[identifier] !== undefined && !pending.has(identifier)) continue;
    if (pending.has(identifier)) {
      // Unmark it first, so a replacement that fails to schedule is retried, not taken as delivered.
      delete handled[identifier];
      await saveResetCreditReminders(handled);
      await Notifications.cancelScheduledNotificationAsync(identifier);
    }
    const { title, body } = resetCreditReminderText(
      reminder,
      Math.max(now, reminder.remindAt),
      resolve,
    );
    await Notifications.scheduleNotificationAsync({
      identifier,
      content: { title, body, data: { environmentIds: reminder.environmentIds } },
      trigger:
        reminder.remindAt > now
          ? {
              type: Notifications.SchedulableTriggerInputTypes.DATE,
              date: reminder.remindAt,
              channelId: CHANNEL_ID,
            }
          : { channelId: CHANNEL_ID },
    });
    handled[identifier] = reminder.expiresAt;
  }
  await saveResetCreditReminders(
    Object.fromEntries(Object.entries(handled).filter(([, expiresAt]) => expiresAt > now)),
  );
}

export function ResetCreditReminderCoordinator() {
  const resolve = useMessages();
  const state = useAtomValue(reminderStateAtom);
  const allowed = useAtomValue(notificationsAllowedAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules OS notifications for banked reset credits before they expire
  useEffect(() => {
    if (!allowed) return;
    syncing = syncing
      .then(() => syncReminders(state, resolve))
      .catch((error: unknown) => {
        console.warn("Could not schedule reset credit reminders", error);
      });
  }, [state, resolve, allowed]);
  return null;
}
