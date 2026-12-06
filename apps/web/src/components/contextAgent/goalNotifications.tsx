import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  ContextAgentAttention,
  ContextAgentAttentionReason,
  EnvironmentId,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { useRightPanelStore } from "../../rightPanelStore";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { environmentSummaries } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  threadNotificationTag,
} from "../../threadNotifications";
import { toastManager } from "../ui/toast";
import { createGoalAttentionGate } from "./goalNotifications.logic";

const TITLES = {
  decision: msg("Decision needed", {
    $context: "notification: a context-agent Goal asks a person",
  }),
  approval: msg("Approval needed"),
  completed: msg("Goal completed", { $context: "notification about a context-agent Goal" }),
  failed: msg("Goal failed", { $context: "notification about a context-agent Goal" }),
} satisfies Record<ContextAgentAttentionReason, string>;

const ended = (reason: ContextAgentAttentionReason) =>
  reason === "completed" || reason === "failed";

/**
 * Tells the user, as a thread's notifications do, when a context-agent Goal in any connected
 * environment starts waiting for them or ends. The server brings the thread back from settled;
 * the notification opens it with its board. App-lifetime.
 */
export function startContextAgentGoalNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const isNew = createGoalAttentionGate();
  const watched = new Map<EnvironmentId, () => void>();

  const open = (environmentId: EnvironmentId, attention: ContextAgentAttention) => {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: attention.threadId },
    });
    useRightPanelStore
      .getState()
      .openContextAgentBoard(scopeThreadRef(environmentId, attention.threadId));
  };

  const present = (environmentId: EnvironmentId, attention: ContextAgentAttention) => {
    const key = threadKey({ environmentId, threadId: attention.threadId });
    if (registry.get(environmentThreadShells.hiddenThreadKeysAtom).has(key)) return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const title = m(TITLES[attention.reason]);
    if (hasNotificationSound(mode)) {
      void playNotificationSound(ended(attention.reason) ? "completion" : "input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (looking) {
      if (!inAppNotificationsEnabled) return;
      const toastId = toastManager.add({
        type:
          attention.reason === "failed"
            ? "error"
            : attention.reason === "completed"
              ? "success"
              : "warning",
        title,
        description: attention.threadTitle,
        data: {
          hideCopyButton: true,
          leadingIcon:
            attention.reason === "completed" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : attention.reason === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : attention.reason === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open board", { $context: "opens a context-agent Goal's board" })),
          onClick: () => {
            toastManager.close(toastId);
            open(environmentId, attention);
          },
        },
      });
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, {
        body: attention.threadTitle,
        // Its own tag, so it does not replace the thread's run notification.
        tag: `goal:${threadNotificationTag(environmentId, attention.threadId)}`,
        silent: true,
      });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        open(environmentId, attention);
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const watch = (environmentId: EnvironmentId) =>
    registry.subscribe(
      contextAgentBoardEnvironment.attention({ environmentId, input: {} }),
      (result) => {
        const attention = AsyncResult.getOrElse(result, () => null);
        if (attention === null || !isNew(environmentId, attention)) return;
        present(environmentId, attention);
      },
    );

  const sync = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const environmentIds = new Set(
      enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [],
    );
    for (const [environmentId, stop] of watched) {
      if (environmentIds.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
    }
  };

  const unsubscribeSettings = subscribeClientSettings(sync);
  const unsubscribeEnvironments = registry.subscribe(environmentSummaries.environmentIdsAtom, sync);
  sync();
  return () => {
    unsubscribeSettings();
    unsubscribeEnvironments();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
