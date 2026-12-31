import {
  pingNotify,
  type PingIncomingMessage,
  type PingNotifySynced,
} from "@t3tools/client-runtime/state/ping-notify";
import { pingScope } from "@t3tools/client-runtime/state/ping-sidebar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Notifications from "expo-notifications";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import { environmentServerConfigsAtom } from "../../state/server";
import { buildMessagingNotificationContent } from "./messagingNotificationContent";
import { arePhoneMutesImported, readMessagingPrefs } from "./messagingPrefsStore";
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
  let synced: PingNotifySynced | "loading" | null = null;
  /** What arrived, and when, before the conversations and synced choices were here to decide by. */
  let waiting: Array<{ readonly event: PingIncomingMessage; readonly now: number }> = [];
  let lastSequence = 0;
  // Reconnecting replays recent messages, so what was already handled is remembered by id.
  const handled = new Set<string>();

  const stopWatching = () => {
    watching?.stop();
    watching = null;
    overview = null;
    synced = null;
    waiting = [];
    lastSequence = 0;
  };

  const watchEnvironment = (environmentId: EnvironmentId) => {
    stopWatching();
    const decide = ({ event, now }: (typeof waiting)[number], choices: PingNotifySynced | null) => {
      if (overview === null) return;
      handled.add(event.message.id);
      for (const id of handled) {
        if (handled.size <= HANDLED_LIMIT) break;
        handled.delete(id);
      }
      const serverConfig = registry.get(environmentServerConfigsAtom).get(environmentId);
      const settings = {
        global: "dms-and-mentions",
        overrides: readMessagingPrefs().notifyOverrides,
        doNotDisturb: serverConfig?.settings.messagingDoNotDisturb === true,
        mutesImported: arePhoneMutesImported(pingScope(environmentId, overview.me)),
        synced: choices,
      } as const;
      if (pingNotify({ overview, event, settings, now })?.alert !== true) return;
      void scheduleLocalMessagingNotification({
        stillWatching: () => watching?.environmentId === environmentId,
        environmentId,
        overview,
        conversationKey: event.key,
        message: event.message,
      }).catch(() => undefined);
    };
    const decideWaiting = () => {
      if (overview === null || synced === "loading") return;
      const held = waiting;
      waiting = [];
      for (const item of held) decide(item, synced);
    };
    const stopOverview = registry.subscribe(
      teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
      (result) => {
        overview = valueOf(result);
        decideWaiting();
      },
      { immediate: true },
    );
    const stopSynced = registry.subscribe(
      teamRelayEnvironment.pingNotifySynced(environmentId),
      (value) => {
        synced = value;
        decideWaiting();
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
          (entry) =>
            entry.sequence > lastSequence &&
            !handled.has(entry.message.id) &&
            !waiting.some(({ event }) => event.message.id === entry.message.id),
        );
        lastSequence = state.sequence;
        const now = Date.now() / 1000;
        for (const event of fresh) waiting.push({ event, now });
        decideWaiting();
      },
      { immediate: true },
    );
    watching = {
      environmentId,
      stop: () => {
        stopOverview();
        stopSynced();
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
