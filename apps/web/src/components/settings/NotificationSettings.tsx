import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { MessagingNotifications } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        permissionMessage ??
        gt`System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3 Code is open.`
      }
      control={
        <Select
          value={mode}
          disabled={requesting}
          onValueChange={async (value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            setPermissionMessage(null);
            if (hasNotificationSound(value)) unlockNotificationAudio();
            if (hasDesktopNotifications(value)) {
              if (typeof Notification === "undefined" || !window.isSecureContext) {
                setPermissionMessage(
                  gt`Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.`,
                );
                return;
              }
              setRequesting(true);
              const permission = await settlePromise(() => Notification.requestPermission());
              setRequesting(false);
              if (permission._tag === "Failure") {
                setPermissionMessage(
                  gt`Notifications are unavailable in this browser. Sound only is still available.`,
                );
                return;
              }
              if (permission.value !== "granted") {
                setPermissionMessage(
                  gt`Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.`,
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread notifications`}>
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const MESSAGING_NOTIFICATION_LABELS = {
  off: msg({ context: "messaging notification setting, no notifications" })`Off`,
  "dms-and-mentions": msg("DMs and mentions"),
  all: msg({ context: "messaging notification setting" })`All new messages`,
} satisfies Record<MessagingNotifications, string | Msg>;

const isMessagingNotifications = (value: unknown): value is MessagingNotifications =>
  value === "off" || value === "dms-and-mentions" || value === "all";

/** Which Messaging messages notify; delivery follows the thread notification choice above. */
export function MessagingNotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const value = useScopedSettings((settings) => settings.messagingNotifications);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("messaging-notifications")}
      description={gt`New messages in other conversations: DMs, mentions and replies in your threads, or every message. A conversation's own bell menu overrides this.`}
      control={
        <Select
          value={value}
          onValueChange={(next) => {
            if (isMessagingNotifications(next)) updateSettings({ messagingNotifications: next });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-56"
            aria-label={gt`Messaging notifications`}
          >
            <SelectValue>{m(MESSAGING_NOTIFICATION_LABELS[value])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(MESSAGING_NOTIFICATION_LABELS).map(([option, label]) => (
              <SelectItem key={option} hideIndicator value={option}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
