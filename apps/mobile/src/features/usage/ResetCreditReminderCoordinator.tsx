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

import type { MessageResolver } from "../../i18n/messages";
import { loadResetCreditReminders, saveResetCreditReminders } from "../../persistence/imperative";
import { environmentPresentations } from "../../state/presentation";

const IDENTIFIER_PREFIX = "reset-credit:";
const CHANNEL_ID = "agent-alerts";

// Provider statuses push every few minutes; only a changed reminder list reschedules.
const remindersAtom = Atom.make((get) =>
  resetCreditReminders(get(environmentPresentations.presentationsWithProvidersAtom), Date.now()),
).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));

let syncing: Promise<void> = Promise.resolve();

/** The OS delivers each reminder at its time, so it arrives while the app is closed. */
async function syncReminders(
  reminders: ReadonlyArray<ResetCreditReminderDue>,
  resolve: MessageResolver,
) {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return;
  if (!(await Notifications.getPermissionsAsync()).granted) return;
  const now = Date.now();
  const handled = { ...(await loadResetCreditReminders()) };
  const wanted = new Set(reminders.map((reminder) => IDENTIFIER_PREFIX + reminder.key));
  for (const request of await Notifications.getAllScheduledNotificationsAsync()) {
    if (!request.identifier.startsWith(IDENTIFIER_PREFIX) || wanted.has(request.identifier)) {
      continue;
    }
    await Notifications.cancelScheduledNotificationAsync(request.identifier);
    delete handled[request.identifier];
  }
  for (const reminder of reminders) {
    const identifier = IDENTIFIER_PREFIX + reminder.key;
    if (handled[identifier] !== undefined) continue;
    const { title, body } = resetCreditReminderText(
      reminder,
      Math.max(now, reminder.remindAt),
      resolve,
    );
    await Notifications.scheduleNotificationAsync({
      identifier,
      content: { title, body },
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
  const reminders = useAtomValue(remindersAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules OS notifications for banked reset credits before they expire
  useEffect(() => {
    syncing = syncing
      .then(() => syncReminders(reminders, resolve))
      .catch((error: unknown) => {
        console.warn("Could not schedule reset credit reminders", error);
      });
  }, [reminders, resolve]);
  return null;
}
