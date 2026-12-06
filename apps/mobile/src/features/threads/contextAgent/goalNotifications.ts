import {
  createGoalAttentionGate,
  GOAL_ATTENTION_TITLES,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ContextAgentAttention, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { m } from "../../../i18n/messages";
import { appAtomRegistry } from "../../../state/atom-registry";
import { contextAgentBoardEnvironment } from "../../../state/contextAgentBoard";
import { connectedEnvironmentIdsAtom } from "../../../state/presentation";
import { environmentThreadShells } from "../../../state/threads";

/**
 * Posts the attention as a local notification, which the agent notifications' handler presents
 * (not over the thread on screen) and opens (the thread) on a tap. Nothing shows without the
 * permission the agent notifications asked for; this never asks.
 */
async function postGoalAttention(environmentId: EnvironmentId, attention: ContextAgentAttention) {
  const permissions = await Notifications.getPermissionsAsync();
  if (!permissions.granted) return;
  await Notifications.scheduleNotificationAsync({
    content: {
      title: m(GOAL_ATTENTION_TITLES[attention.reason]),
      body: attention.threadTitle,
      data: { environmentId, threadId: attention.threadId },
    },
    // The channel the agent notification permission creates.
    trigger: Platform.OS === "android" ? { channelId: "agent-alerts" } : null,
  });
}

/**
 * Tells the user when a context-agent Goal in a connected environment starts waiting for them or
 * ends, while the app runs: the server brings the thread back from settled, and the notification
 * opens it. A hidden thread stays quiet, and the same waits are told once. App-lifetime.
 */
export function installContextAgentGoalNotifications(): () => void {
  const isNew = createGoalAttentionGate();
  const watched = new Map<EnvironmentId, () => void>();

  const watch = (environmentId: EnvironmentId) =>
    appAtomRegistry.subscribe(
      contextAgentBoardEnvironment.attention({ environmentId, input: {} }),
      (result) => {
        const attention = AsyncResult.getOrElse(result, () => null);
        if (attention === null || !isNew(environmentId, attention)) return;
        const key = threadKey({ environmentId, threadId: attention.threadId });
        if (appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(key)) return;
        void postGoalAttention(environmentId, attention).catch(() => undefined);
      },
    );

  const sync = () => {
    const environmentIds = new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom));
    for (const [environmentId, stop] of watched) {
      if (environmentIds.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
    }
  };

  const unsubscribe = appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, sync, {
    immediate: true,
  });
  return () => {
    unsubscribe();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
