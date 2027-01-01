import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  PHONE_ALERT_HOLD_DESCRIPTION,
  PHONE_ALERT_HOLD_TITLE,
  phoneAlertHoldTargets,
} from "@t3tools/client-runtime/phone-alert-hold";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentsWithScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import {
  applyLiveActivityUpdatesPreference,
  isLiveActivityEnvironmentUpdateError,
} from "../notifications/liveActivityPreferences.ts";
import {
  type NotificationPermission,
  pushRegistrationAtom,
  readNotificationPermission,
  readPushSessionClerkToken,
  refreshPushRegistration,
  requestNotificationPermission,
} from "../notifications/pushRegistration.ts";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { openAccount } from "./T3ConnectProfilePage.tsx";

async function alertOpenSettings(title: string, message: string): Promise<void> {
  const buttons = [
    { title: mNow(msg("Cancel")), style: "cancel" as const },
    { title: mNow(msg("Open Settings")) },
  ];
  if ((await showAlert(title, message, buttons)) === 1) t3Platform().openAppSettings();
}

function isAndroidLiveUpdateSettingsSupported(): boolean {
  if (Platform.OS !== "android") return false;
  try {
    const version = t3Platform().getAppBuild().systemVersion;
    const major = Number.parseInt(version.split(".")[0] ?? "", 10);
    return Number.isFinite(major) && major >= 36;
  } catch {
    return false;
  }
}

function PhoneAlertHoldSection() {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environments = [...presentations].map(([environmentId, presentation]) => ({
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
  }));
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const targets = phoneAlertHoldTargets(environments, (id) => writable.has(id));
  if (targets.length === 0) return null;
  return (
    <GroupedSection footer={m(PHONE_ALERT_HOLD_DESCRIPTION)}>
      <ScopedSettingSwitch
        title={m(PHONE_ALERT_HOLD_TITLE)}
        targets={targets}
        write={({ environmentId }, on) =>
          runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch: { holdPhoneAlertsAtComputer: on } } },
            { reportFailure: false },
          )
        }
      />
    </GroupedSection>
  );
}

/** Settings → Notifications: Device Notifications and iOS Live Activities / Android Live Updates. */
export function NotificationsScreen() {
  const m = useMessages();
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const registration = useAtomValue(pushRegistrationAtom);
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [permission, setPermission] = useState<NotificationPermission | "checking">("checking");
  const [requesting, setRequesting] = useState(false);
  const [liveActivityUpdating, setLiveActivityUpdating] = useState(false);
  const [savingOnlyWhenNeeded, setSavingOnlyWhenNeeded] = useState(false);
  const liveActivityWriteInFlight = useRef(false);

  const isAndroid = Platform.OS === "android";
  const supportsAndroidLiveUpdateSettings = isAndroidLiveUpdateSettingsSupported();
  const isSignedIn = account !== null;
  const environmentCount = catalog.entries.size;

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

  const promptSignInForLiveActivities = async () => {
    const choice = await showAlert(
      mNow(msg`Sign in to ${{ product: "T3 Connect" }}`),
      mNow(
        msg`Live Activity updates require ${{ product: "T3 Connect" }} so relay can deliver updates to this device.`,
      ),
      [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Continue")) }],
    );
    if (choice === 1) openAccount();
  };

  const enableNotifications = async () => {
    if (!isSignedIn) {
      const choice = await showAlert(
        mNow(msg`Sign in to ${{ product: "T3 Connect" }}`),
        mNow(
          msg`Notifications require ${{ product: "T3 Connect" }} so the relay can deliver them to this device.`,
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
    const { status, withPushToken } = appAtomRegistry.get(pushRegistrationAtom);
    if (next === "granted" && !(status === "registered" && withPushToken)) {
      void showAlert(
        mNow(msg("Couldn't finish enabling notifications")),
        mNow(
          msg`Notification access was granted, but this device could not be registered with ${{ product: "T3 Connect" }}. Notifications will start once registration succeeds.`,
        ),
      );
    }
  };

  const onNotificationsChange = (value: boolean) => {
    if (value) {
      void enableNotifications();
      return;
    }
    void alertOpenSettings(
      mNow(msg("Disable notifications")),
      mNow(msg`Open system Settings to disable notifications for ${{ product: "AK Code" }}.`),
    );
  };

  const changeAlertTiming = async (patch: {
    notificationsOnlyWhenNeeded?: boolean;
    notifyAfterSubagentsFinish?: boolean;
  }) => {
    setSavingOnlyWhenNeeded(true);
    try {
      // The switch reads memory, so the relay follows it even if the file write fails.
      await savePreferences(patch).catch(() => undefined);
      if (!(await refreshPushRegistration())) {
        void showAlert(
          mNow(msg("Couldn't update notifications")),
          mNow(
            msg`Your choice is saved, but this device could not reach ${{ product: "T3 Connect" }}. It will apply the next time you open the app.`,
          ),
        );
      }
    } finally {
      setSavingOnlyWhenNeeded(false);
    }
  };

  const onLiveActivitiesChange = async (enabled: boolean) => {
    if (liveActivityWriteInFlight.current) return;
    if (enabled && !isSignedIn) {
      await promptSignInForLiveActivities();
      return;
    }

    liveActivityWriteInFlight.current = true;
    setLiveActivityUpdating(true);
    try {
      if (enabled && isAndroid) {
        const nextPerm = await requestNotificationPermission().catch(() => null);
        if (nextPerm === null) {
          void showAlert(
            mNow(msg("Ongoing activity unavailable")),
            mNow(msg("Could not enable agent notifications.")),
          );
          return;
        }
        setPermission(nextPerm);
        if (nextPerm !== "granted") {
          await alertOpenSettings(
            mNow(msg("Notification permission needed")),
            mNow(msg("Enable notifications in system Settings to show ongoing agent activity.")),
          );
          return;
        }
      }

      const clerkToken = isSignedIn ? await readPushSessionClerkToken() : null;
      if (enabled && !clerkToken) {
        await promptSignInForLiveActivities();
        return;
      }

      const { someUnsupported } = await applyLiveActivityUpdatesPreference({
        enabled,
        previousEnabled: preferences.liveActivitiesEnabled,
        clerkToken,
      });

      if (someUnsupported) {
        void showAlert(
          mNow(msg("Some environments need an update")),
          mNow(
            msg(
              "The device preference was saved. Update older environment servers to apply the setting there.",
            ),
          ),
        );
      } else if (enabled) {
        if (appAtomRegistry.get(pushRegistrationAtom).status === "registered") {
          void showAlert(
            isAndroid
              ? mNow(msg("Ongoing activity enabled"))
              : mNow(msg("Live Activities enabled")),
            environmentCount > 0
              ? mNow(msg("Agent activity updates are enabled for eligible environments."))
              : mNow(
                  msg(
                    "Agent activity updates are enabled. Add an environment to start receiving updates.",
                  ),
                ),
          );
        } else {
          void showAlert(
            mNow(msg("Couldn't finish enabling activity updates")),
            mNow(
              msg`This device could not be registered with ${{ product: "T3 Connect" }}, so activity updates won't appear yet. They'll start once registration succeeds.`,
            ),
          );
        }
      }
    } catch (error) {
      if (isLiveActivityEnvironmentUpdateError(error)) {
        void showAlert(
          mNow(msg("Some environments were updated")),
          mNow(
            msg`The device setting was not saved. The new setting was applied to: ${{ environments: error.updatedEnvironments.join(", ") }}.`,
          ),
        );
      } else {
        void showAlert(
          isAndroid
            ? mNow(msg("Ongoing activity unavailable"))
            : mNow(msg("Live Activities unavailable")),
          error instanceof Error
            ? (errorDisplayMessage(error, mNow) ?? error.message)
            : mNow(msg("Could not enable agent activity updates.")),
        );
      }
    } finally {
      liveActivityWriteInFlight.current = false;
      setLiveActivityUpdating(false);
    }
  };

  const notificationsReady = registration.status === "registered" && registration.withPushToken;
  const deviceRegistered = registration.status === "registered";
  const liveActivityTitle = isAndroid
    ? supportsAndroidLiveUpdateSettings
      ? m(msg("Agent Live Updates"))
      : m(msg("Ongoing Agent Activity"))
    : m(msg("Live Activity Updates"));
  const liveActivityDescription = isAndroid
    ? m(msg("Show running agents and pending approvals in an ongoing notification"))
    : m(msg("Show running agents and pending approvals on the Lock Screen and Dynamic Island"));
  const liveActivityChecked =
    !accountLoaded || !preferencesLoaded
      ? null
      : isSignedIn &&
        (preferences.liveActivitiesEnabled || liveActivityUpdating) &&
        deviceRegistered;

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Agent activity"))}>
        <ToggleRow
          title={m(msg("Device Notifications"))}
          description={m(
            msg("Approvals, questions and finished work, from every environment on your account"),
          )}
          value={permission === "checking" ? null : permission === "granted" && notificationsReady}
          disabled={!accountLoaded || requesting}
          onChange={onNotificationsChange}
        />
        <ToggleRow
          title={m(msg("Only when a thread needs you"))}
          description={m(msg("Approvals, questions and failures. Finished turns stay quiet."))}
          value={preferencesLoaded ? preferences.notificationsOnlyWhenNeeded : null}
          disabled={savingOnlyWhenNeeded}
          onChange={(value) => void changeAlertTiming({ notificationsOnlyWhenNeeded: value })}
        />
        <ToggleRow
          title={m(msg("Wait for subagents before notifying"))}
          description={m(msg("Delay completion alerts until the thread’s subagents finish."))}
          value={preferencesLoaded ? preferences.notifyAfterSubagentsFinish : null}
          disabled={savingOnlyWhenNeeded || preferences.notificationsOnlyWhenNeeded}
          onChange={(value) => void changeAlertTiming({ notifyAfterSubagentsFinish: value })}
        />
        <ToggleRow
          title={liveActivityTitle}
          description={liveActivityDescription}
          value={liveActivityChecked}
          disabled={!accountLoaded || !preferencesLoaded || liveActivityUpdating}
          onChange={(value) => void onLiveActivitiesChange(value)}
        />
        {/* The switch reads off until this device registers, so it cannot turn a saved preference off. */}
        {(!isSignedIn || !deviceRegistered) &&
        accountLoaded &&
        preferencesLoaded &&
        preferences.liveActivitiesEnabled ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Turn off Live Activity preference"))}
            disabled={liveActivityUpdating}
            onPress={() => void onLiveActivitiesChange(false)}
          />
        ) : null}
        {supportsAndroidLiveUpdateSettings ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Live Update Settings"))}
            onPress={() => {
              if (!t3Platform().openAndroidLiveUpdateSettings()) {
                void showAlert(
                  mNow(msg("Couldn't open Settings")),
                  mNow(
                    msg`Open Android Settings, select ${{ product: "AK Code" }}, then enable Live Updates in Notifications.`,
                  ),
                );
              }
            }}
          />
        ) : null}
      </GroupedSection>
      <PhoneAlertHoldSection />
      {!isSignedIn && accountLoaded ? (
        <Note>
          {m(msg`Sign in to ${{ product: "T3 Connect" }} to receive notifications on this device.`)}
        </Note>
      ) : null}
    </SettingsPage>
  );
}
