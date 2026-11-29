import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import {
  type NotificationPermission,
  pushRegistrationAtom,
  readNotificationPermission,
  requestNotificationPermission,
} from "../notifications/pushRegistration.ts";
import { Note, NOT_AVAILABLE_YET, SettingsPage, ToggleRow } from "./controls.tsx";
import { openAccount } from "./T3ConnectProfilePage.tsx";

const OPEN_SETTINGS = [{ title: "Cancel", style: "cancel" as const }, { title: "Open Settings" }];

async function alertOpenSettings(title: string, message: string): Promise<void> {
  if ((await showAlert(title, message, OPEN_SETTINGS)) === 1) t3Platform().openAppSettings();
}

/** apps/mobile's Settings → Notifications, without Live Activities (the trial has no widget). */
export function NotificationsScreen() {
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const registration = useAtomValue(pushRegistrationAtom);
  const [permission, setPermission] = useState<NotificationPermission | "checking">("checking");
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    let current = true;
    const read = () =>
      void readNotificationPermission().then((next) => {
        if (current) setPermission(next);
      });
    read();
    const stop = onAppStateChange((state) => {
      if (state === "active") read();
    });
    return () => {
      current = false;
      stop();
    };
  }, []);

  const enable = async () => {
    if (account === null) {
      const choice = await showAlert(
        "Sign in to T3 Connect",
        "Notifications require T3 Connect so the relay can deliver them to this device.",
        [{ title: "Cancel", style: "cancel" }, { title: "Continue" }],
      );
      if (choice === 1) openAccount();
      return;
    }
    if (permission === "denied") {
      await alertOpenSettings(
        "Notifications disabled",
        "Notifications were denied for this app. Open Settings to enable them.",
      );
      return;
    }
    setRequesting(true);
    const next = await requestNotificationPermission().catch(() => null);
    setRequesting(false);
    if (next === null) {
      void showAlert("Notifications unavailable", "Could not request notification permission.");
      return;
    }
    setPermission(next);
    if (next === "denied") {
      void showAlert("Notifications disabled", "Notifications were not enabled.");
      return;
    }
    // requestNotificationPermission awaits the registration, so the atom is current here.
    const { status, withPushToken } = appAtomRegistry.get(pushRegistrationAtom);
    if (next === "granted" && !(status === "registered" && withPushToken)) {
      void showAlert(
        "Couldn't finish enabling notifications",
        "Notification access was granted, but this device could not be registered with T3 Connect. Notifications will start once registration succeeds.",
      );
    }
  };

  const onChange = (value: boolean) => {
    if (value) {
      void enable();
      return;
    }
    void alertOpenSettings(
      "Disable notifications",
      "Open system Settings to disable notifications for T3 Code.",
    );
  };

  const ready = registration.status === "registered" && registration.withPushToken;
  return (
    <SettingsPage>
      <GroupedSection title="Agent activity">
        <ToggleRow
          title="Device Notifications"
          description="Approvals, questions and finished work, from every environment on your account"
          value={permission === "checking" ? null : permission === "granted" && ready}
          disabled={!accountLoaded || requesting}
          onChange={onChange}
        />
        <ToggleRow
          title="Live Activity Updates"
          description={NOT_AVAILABLE_YET}
          value={false}
          disabled
          onChange={() => undefined}
        />
      </GroupedSection>
      {account === null && accountLoaded ? (
        <Note>Sign in to T3 Connect to receive notifications on this device.</Note>
      ) : null}
    </SettingsPage>
  );
}
