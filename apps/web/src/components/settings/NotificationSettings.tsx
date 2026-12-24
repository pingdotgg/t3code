import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BellIcon } from "lucide-react";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationMode,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { isElectron } from "../../env";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";
import { NOTIFICATION_EVENTS, useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const desktop = hasDesktopNotifications(settings.notificationMode);
  const sound = hasNotificationSound(settings.notificationMode);
  const allowed = typeof Notification !== "undefined" && Notification.permission === "granted";
  const system = setting("thread-notifications");
  const soundSetting = setting("notification-sound");
  const inApp = setting("in-app-notifications");
  const denied = gt`Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.`;
  const warning = permissionMessage ?? (desktop && !allowed ? denied : null);

  const toggleSystem = async (checked: boolean) => {
    setPermissionMessage(null);
    if (checked && !allowed) {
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
        setPermissionMessage(denied);
        return;
      }
    }
    updateSettings({ notificationMode: notificationMode(checked, sound) });
  };

  return (
    <SettingsPageContainer>
      <SettingsSection id="notifications" hideTitle title={gt`Notifications`}>
        <SettingsSearchTarget {...system} className="flex items-center gap-4 p-4">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <BellIcon aria-hidden className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h3 className="text-sm font-medium">{system.title}</h3>
            <p className="text-xs leading-normal text-muted-foreground">
              <T>Show system notifications for the events configured below.</T>
            </p>
            {warning ? (
              <p role="alert" className="text-xs text-warning-foreground">
                {warning}
              </p>
            ) : null}
          </div>
          <Switch
            aria-label={system.title}
            checked={desktop}
            disabled={requesting}
            onCheckedChange={toggleSystem}
          />
        </SettingsSearchTarget>
      </SettingsSection>

      <SettingsSection title={gt`Notify me on`}>
        <SettingsRow
          {...setting("notifications-only-when-needed")}
          description={<T>Approvals, questions and failures. Finished turns stay quiet.</T>}
          control={
            <Switch
              checked={settings.notificationsOnlyWhenNeeded}
              disabled={settings.notificationMode === "off"}
              onCheckedChange={(checked) =>
                updateSettings({ notificationsOnlyWhenNeeded: checked })
              }
              aria-label={gt`Only when a thread needs you`}
            />
          }
        />
        {NOTIFICATION_EVENTS.map(({ id, key, title, description }) => (
          <SettingsRow
            key={key}
            id={id}
            title={m(title)}
            description={m(description)}
            aria-disabled={!desktop}
            control={
              <Switch
                aria-label={m(title)}
                checked={settings[key]}
                disabled={!desktop}
                onCheckedChange={(checked) => updateSettings({ [key]: checked })}
              />
            }
          />
        ))}
        <SettingsRow
          {...setting("inbox-activity")}
          description={<T>When an item gets new activity. You can configure it per inbox group.</T>}
          aria-disabled={!desktop}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!desktop}
              render={desktop ? <Link to="/settings/inbox" /> : undefined}
            >
              <T>Edit in Inbox</T>
            </Button>
          }
        />
      </SettingsSection>

      <SettingsSection title={gt`Sound and in-app notifications`}>
        <SettingsRow
          {...soundSetting}
          description={
            <T>
              Play sounds for thread and review guide events, even when system notifications are
              off.
            </T>
          }
          control={
            <Switch
              aria-label={soundSetting.title}
              checked={sound}
              disabled={requesting}
              onCheckedChange={(checked) => {
                if (checked) unlockNotificationAudio();
                updateSettings({ notificationMode: notificationMode(desktop, checked) });
              }}
            />
          }
        />
        <SettingsRow
          {...inApp}
          description={
            <T>
              Show a toast when another thread finishes, fails, or needs input or approval while
              this app has focus.
            </T>
          }
          control={
            <Switch
              checked={settings.inAppNotificationsEnabled}
              onCheckedChange={(checked) => updateSettings({ inAppNotificationsEnabled: checked })}
              aria-label={inApp.title}
            />
          }
        />
        {isElectron ? (
          <SettingsRow
            {...setting("host-request-notifications")}
            description={
              <T>
                Show a notification when a machine asks to join. Dismissing or rejecting a request
                silences new notifications for 24 hours.
              </T>
            }
            control={
              <Switch
                checked={settings.hostRequestNotificationsEnabled}
                onCheckedChange={(checked) =>
                  updateSettings({ hostRequestNotificationsEnabled: checked })
                }
                aria-label={gt`T3 Connect join requests`}
              />
            }
          />
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
