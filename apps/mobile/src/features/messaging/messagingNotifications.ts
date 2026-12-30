import { messagingNotifyReason } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Notifications from "expo-notifications";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import { environmentServerConfigsAtom } from "../../state/server";
import { buildMessagingNotificationContent } from "./messagingNotificationContent";
import { readMessagingPrefs } from "./messagingPrefsStore";
import { messagingEnvironmentIdAtom, teamRelayEnvironment } from "./messagingState";

const MESSAGING_ANDROID_CHANNEL_ID = "messaging-alerts";
const HANDLED_LIMIT = 500;

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
  AsyncResult.isSuccess(result) ? result.value : null;

let androidChannelReady = false;

async function ensureAndroidMessagingChannel(): Promise<void> {
  if (Platform.OS !== "android" || androidChannelReady) return;
  const resolve = await getMessages();
  await Notifications.setNotificationChannelAsync(MESSAGING_ANDROID_CHANNEL_ID, {
    name: resolve(msg("Messages")),
    importance: Notifications.AndroidImportance.HIGH,
  });
  androidChannelReady = true;
}

async function scheduleLocalMessagingNotification(input: {
  /** False once the person signed out, which can happen while this waits. */
  readonly stillWatching: () => boolean;
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly conversationKey: string;
  readonly message: TeamRelayChatMessage;
}): Promise<void> {
  const permissions = await Notifications.getPermissionsAsync();
  if (!permissions.granted) return;
  await ensureAndroidMessagingChannel();
  const resolve = await getMessages();
  const { title, body } = buildMessagingNotificationContent({
    overview: input.overview,
    conversationKey: input.conversationKey,
    message: input.message,
    resolve,
  });
  if (!input.stillWatching()) return;
  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      sound: true,
      // Opaque routing keys only; notificationPayload.ts routes these via messagingPushPath.
      data: {
        environmentId: input.environmentId,
        conversationKey: input.conversationKey,
        ...(input.message.rootId ? { rootId: input.message.rootId } : {}),
      },
    },
    trigger: Platform.OS === "android" ? { channelId: MESSAGING_ANDROID_CHANNEL_ID } : null,
  });
}

/** Signing out: message alerts and due reminders already in the tray show the account's messages. */
export async function dismissMessagingNotifications(): Promise<void> {
  const presented = await Notifications.getPresentedNotificationsAsync();
  await Promise.all(
    presented
      .filter(({ request }) => typeof request.content.data?.conversationKey === "string")
      .map(({ request }) => Notifications.dismissNotificationAsync(request.identifier)),
  );
}

/**
 * Watches the active Messaging environment for incoming DMs and mentions and fires local OS
 * notifications when notification permission is granted. Message text is never logged.
 */
export function installMessagingNotifications(registry: AtomRegistry.AtomRegistry): () => void {
  let watching: { readonly environmentId: EnvironmentId; readonly stop: () => void } | null = null;
  let overview: TeamRelayChatOverview | null = null;
  let lastSequence = 0;
  // Reconnecting replays recent messages, so what was already handled is remembered by id.
  const handled = new Set<string>();

  const stopWatching = () => {
    watching?.stop();
    watching = null;
    overview = null;
    lastSequence = 0;
  };

  const watchEnvironment = (environmentId: EnvironmentId) => {
    stopWatching();
    const stopOverview = registry.subscribe(
      teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
      (result) => {
        overview = valueOf(result);
      },
      { immediate: true },
    );
    const stopIncoming = registry.subscribe(
      teamRelayEnvironment.chatIncoming({
        environmentId,
        input: { conversation: null, incoming: true },
      }),
      (result) => {
        const state = valueOf(result);
        if (state === null || state.sequence <= lastSequence) return;
        const fresh = state.events.filter(
          (entry) => entry.sequence > lastSequence && !handled.has(entry.message.id),
        );
        lastSequence = state.sequence;
        if (overview === null || fresh.length === 0) return;
        for (const entry of fresh) handled.add(entry.message.id);
        for (const id of handled) {
          if (handled.size <= HANDLED_LIMIT) break;
          handled.delete(id);
        }
        const serverConfig = registry.get(environmentServerConfigsAtom).get(environmentId);
        if (serverConfig?.settings.messagingDoNotDisturb === true) return;
        const overrides = readMessagingPrefs().notifyOverrides;
        const now = Date.now() / 1000;
        for (const entry of fresh) {
          const reason = messagingNotifyReason({
            overview,
            key: entry.key,
            message: entry.message,
            inThread: entry.inThread,
            groupMentioned: entry.groupMentioned,
            global: "dms-and-mentions",
            overrides,
            now,
          });
          if (reason === null) continue;
          void scheduleLocalMessagingNotification({
            stillWatching: () => watching?.environmentId === environmentId,
            environmentId,
            overview,
            conversationKey: entry.key,
            message: entry.message,
          }).catch(() => undefined);
        }
      },
      { immediate: true },
    );
    watching = {
      environmentId,
      stop: () => {
        stopOverview();
        stopIncoming();
      },
    };
  };

  const stopEnvironment = registry.subscribe(
    messagingEnvironmentIdAtom,
    (environmentId) => {
      if (environmentId === watching?.environmentId) return;
      if (environmentId === null) stopWatching();
      else watchEnvironment(environmentId);
    },
    { immediate: true },
  );

  return () => {
    stopEnvironment();
    stopWatching();
  };
}
