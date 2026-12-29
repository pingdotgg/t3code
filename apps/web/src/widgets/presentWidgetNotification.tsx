import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidgetNotification } from "@t3tools/contracts/threadWidget";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { isWindowWatched } from "../lib/ownerWindow";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../threadNotifications";
import { openWidgetNotification, trackWidgetPopup, useWidgetLiveStore } from "./widgetLiveStore";
import type { WidgetPin } from "./widgetPinsStore";
import { WidgetIcon } from "./WidgetIcon";

const POPUPS_PER_WINDOW = 3;
const POPUP_WINDOW_MS = 10_000;
const recent = new Map<string, ReadonlyArray<number>>();

/**
 * Pops up a notification that is already on the widget's icon, in T3 or on the desktop, following
 * the user's notification settings. A widget that sends many at once only adds to its icon.
 */
export async function presentWidgetNotification(
  threadRef: ScopedThreadRef,
  pin: WidgetPin,
  notification: ThreadWidgetNotification,
  view: Window,
  showThread: () => void,
) {
  if (pin.muted === true) return;
  const now = Date.now();
  const popups = (recent.get(pin.id) ?? []).filter((at) => now - at < POPUP_WINDOW_MS);
  if (popups.length >= POPUPS_PER_WINDOW) return;
  recent.set(pin.id, [...popups, now]);

  const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
  if (hasNotificationSound(notificationMode)) {
    void playNotificationSound("completion", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  const title = pin.name;
  const open = () => {
    showThread();
    openWidgetNotification(threadRef, pin, notification);
  };
  if (isWindowWatched(view)) {
    if (!inAppNotificationsEnabled || useWidgetLiveStore.getState().peek !== null) return;
    const m = await getMessages();
    const toastId = toastManager.add({
      type: notification.tone,
      title: notification.title,
      description: notification.body ?? title,
      data: { threadRef, hideCopyButton: true, leadingIcon: <WidgetIcon pin={pin} /> },
      actionProps: {
        children: m(msg({ context: "verb, opens an app" })`Open`),
        onClick: open,
      },
    });
    trackWidgetPopup(toastId);
    return;
  }
  if (
    !hasDesktopNotifications(notificationMode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  ) {
    return;
  }
  try {
    const popup = new Notification(`${title}: ${notification.title}`, {
      ...(notification.body === undefined ? {} : { body: notification.body }),
      silent: true,
    });
    popup.addEventListener("click", () => {
      popup.close();
      view.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      open();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}
