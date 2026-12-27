import type { MessagingNotifications } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages, type Msg } from "gt-react";

import { NOTIFICATION_MODE_LABELS } from "../../threadNotifications";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useNotificationMode } from "./useNotificationMode";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();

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
            await setMode(value);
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
