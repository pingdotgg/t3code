import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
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

async function alertOpenSettings(title: string, message: string): Promise<void> {
  const buttons = [
    { title: mNow(msg("Cancel")), style: "cancel" as const },
    { title: mNow(msg("Open Settings")) },
  ];
  if ((await showAlert(title, message, buttons)) === 1) t3Platform().openAppSettings();
}

/** apps/mobile's Settings → Notifications, without Live Activities (the trial has no widget). */
export function NotificationsScreen() {
  const m = useMessages();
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
        mNow(msg("Sign in to {product}", { product: "T3 Connect" })),
        mNow(
          msg("Notifications require {product} so the relay can deliver them to this device.", {
            product: "T3 Connect",
          }),
        ),
        [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Continue")) }],
      );
      if (choice === 1) openAccount();
      return;
    }
    if (permission === "denied") {
      await alertOpenSettings(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were denied for this app. Open Settings to enable them.")),
      );
      return;
    }
    setRequesting(true);
    const next = await requestNotificationPermission().catch(() => null);
    setRequesting(false);
    if (next === null) {
      void showAlert(
        mNow(msg("Notifications unavailable")),
        mNow(msg("Could not request notification permission.")),
      );
      return;
    }
    setPermission(next);
    if (next === "denied") {
      void showAlert(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were not enabled.")),
      );
      return;
    }
    // requestNotificationPermission awaits the registration, so the atom is current here.
    const { status, withPushToken } = appAtomRegistry.get(pushRegistrationAtom);
    if (next === "granted" && !(status === "registered" && withPushToken)) {
      void showAlert(
        mNow(msg("Couldn't finish enabling notifications")),
        mNow(
          msg(
            "Notification access was granted, but this device could not be registered with {product}. Notifications will start once registration succeeds.",
            { product: "T3 Connect" },
          ),
        ),
      );
    }
  };

  const onChange = (value: boolean) => {
    if (value) {
      void enable();
      return;
    }
    void alertOpenSettings(
      mNow(msg("Disable notifications")),
      mNow(
        msg("Open system Settings to disable notifications for {product}.", {
          product: "T3 Code",
        }),
      ),
    );
  };

  const ready = registration.status === "registered" && registration.withPushToken;
  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Agent activity"))}>
        <ToggleRow
          title={m(msg("Device Notifications"))}
          description={m(
            msg("Approvals, questions and finished work, from every environment on your account"),
          )}
          value={permission === "checking" ? null : permission === "granted" && ready}
          disabled={!accountLoaded || requesting}
          onChange={onChange}
        />
        <ToggleRow
          title={m(msg("Live Activity Updates"))}
          description={m(NOT_AVAILABLE_YET)}
          value={false}
          disabled
          onChange={() => undefined}
        />
      </GroupedSection>
      {account === null && accountLoaded ? (
        <Note>
          {m(
            msg("Sign in to {product} to receive notifications on this device.", {
              product: "T3 Connect",
            }),
          )}
        </Note>
      ) : null}
    </SettingsPage>
  );
}
