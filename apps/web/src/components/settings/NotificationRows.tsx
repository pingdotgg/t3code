import { useSettingsSubsection } from "./settingsSearch";
import { T } from "gt-react";

import { isElectron } from "../../env";
import { NotificationSettings } from "./NotificationSettings";
import { DeviceSwitchRow } from "./SettingsFields";
import { SettingsSection } from "./settingsLayout";
import { useScopedSettings } from "./useScopedSettings";

export function NotificationRows() {
  const subsection = useSettingsSubsection();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  return (
    <SettingsSection {...subsection("notifications")}>
      <NotificationSettings />
      {mode === "off" ? null : (
        <DeviceSwitchRow
          id="notifications-only-when-needed"
          settingKey="notificationsOnlyWhenNeeded"
          description={<T>Approvals, questions and failures. Finished turns stay quiet.</T>}
        />
      )}
      <DeviceSwitchRow
        id="in-app-notifications"
        settingKey="inAppNotificationsEnabled"
        description={<T>A message inside T3 Code about threads you are not looking at.</T>}
      />
      {isElectron ? (
        <DeviceSwitchRow
          id="host-request-notifications"
          settingKey="hostRequestNotificationsEnabled"
          description={
            <T>When a machine asks to join. Dismissing one keeps it quiet for 24 hours.</T>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
