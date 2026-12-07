import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
  SettingsUnavailableGroup,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ComputerUseSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();

  const mixedComputerAccess = useScopedSettingsMixed(["enableAgentComputerAccess"]);
  const mixedAllowAllApps = useScopedSettingsMixed(["computerUseAllowAllApps"]);
  const mixedAllowedApps = useScopedSettingsMixed(["computerUseAllowedApps"]);
  const mixedScreenCapture = useScopedSettingsMixed(["enableComputerScreenCapture"]);

  const macOsUnavailable =
    connectedEnvironments.length > 0 &&
    !connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.platform.os === "darwin",
    );
  const unavailableMessage = macOsUnavailable
    ? gt`Computer use needs an environment running macOS.`
    : undefined;
  const allowedAppsDisabled =
    macOsUnavailable || (!mixedAllowAllApps && settings.computerUseAllowAllApps);

  return (
    <SettingsSection id="computer-use" title={gt`Computer use`}>
      <SettingsUnavailableGroup message={unavailableMessage}>
        <SettingsRow
          {...searchableSetting("agent-computer-access")}
          serverScoped
          settingKeys={["enableAgentComputerAccess"]}
          description={gt`Let agents read and operate allowed Mac apps on this machine in the background, also when you connect remotely. macOS must grant T3 Code Accessibility permission. Applies when the agent session next starts.`}
          resetAction={
            !macOsUnavailable &&
            (mixedComputerAccess ||
              settings.enableAgentComputerAccess !==
                DEFAULT_SERVER_SETTINGS.enableAgentComputerAccess) ? (
              <SettingResetButton
                ariaLabel={gt`Reset agent computer access to default`}
                onClick={() =>
                  updateSettings({
                    enableAgentComputerAccess: DEFAULT_SERVER_SETTINGS.enableAgentComputerAccess,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["enableAgentComputerAccess"]}
              disabled={macOsUnavailable}
              checked={settings.enableAgentComputerAccess}
              aria-label={gt`Agent computer access`}
              onCheckedChange={(checked) =>
                updateSettings({ enableAgentComputerAccess: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          {...searchableSetting("computer-all-apps")}
          serverScoped
          settingKeys={["computerUseAllowAllApps"]}
          description={gt`Let agents open, read, and control any Mac app on this machine, including apps installed later. Turn this off to allow only the list below.`}
          resetAction={
            !macOsUnavailable &&
            (mixedAllowAllApps ||
              settings.computerUseAllowAllApps !==
                DEFAULT_SERVER_SETTINGS.computerUseAllowAllApps) ? (
              <SettingResetButton
                ariaLabel={gt`Reset allow all computer apps to default`}
                onClick={() =>
                  updateSettings({
                    computerUseAllowAllApps: DEFAULT_SERVER_SETTINGS.computerUseAllowAllApps,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["computerUseAllowAllApps"]}
              disabled={macOsUnavailable}
              checked={settings.computerUseAllowAllApps}
              aria-label={gt`Allow all computer apps`}
              onCheckedChange={(checked) =>
                updateSettings({ computerUseAllowAllApps: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          {...searchableSetting("computer-allowed-apps")}
          serverScoped
          settingKeys={["computerUseAllowedApps"]}
          description={gt`Used when Allow all computer apps is off. Enter exact app names, separated by commas. An empty list allows no apps.`}
          resetAction={
            !allowedAppsDisabled &&
            (mixedAllowedApps || settings.computerUseAllowedApps.length > 0) ? (
              <SettingResetButton
                ariaLabel={gt`Reset allowed computer apps to default`}
                onClick={() =>
                  updateSettings({
                    computerUseAllowedApps: DEFAULT_SERVER_SETTINGS.computerUseAllowedApps,
                  })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              size="sm"
              className="w-full sm:w-64"
              aria-label={gt`Allowed computer apps`}
              disabled={allowedAppsDisabled}
              value={mixedAllowedApps ? "" : settings.computerUseAllowedApps.join(", ")}
              placeholder={mixedAllowedApps ? gt`Mixed` : gt`Calculator, TextEdit`}
              spellCheck={false}
              onCommit={(value) =>
                updateSettings({
                  computerUseAllowedApps: [
                    ...new Set(
                      value
                        .split(",")
                        .map((name) => name.trim())
                        .filter(Boolean),
                    ),
                  ],
                })
              }
            />
          }
        />
        <SettingsRow
          {...searchableSetting("computer-screen-capture")}
          serverScoped
          settingKeys={["enableComputerScreenCapture"]}
          description={gt`Let agents capture an allowed app's window, even behind other windows. Also needs macOS Screen Recording permission. Keep off for text-only control.`}
          resetAction={
            !macOsUnavailable &&
            (mixedScreenCapture ||
              settings.enableComputerScreenCapture !==
                DEFAULT_SERVER_SETTINGS.enableComputerScreenCapture) ? (
              <SettingResetButton
                ariaLabel={gt`Reset allow computer screen captures to default`}
                onClick={() =>
                  updateSettings({
                    enableComputerScreenCapture:
                      DEFAULT_SERVER_SETTINGS.enableComputerScreenCapture,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["enableComputerScreenCapture"]}
              disabled={macOsUnavailable}
              checked={settings.enableComputerScreenCapture}
              aria-label={gt`Allow computer screen captures`}
              onCheckedChange={(checked) =>
                updateSettings({ enableComputerScreenCapture: Boolean(checked) })
              }
            />
          }
        />
      </SettingsUnavailableGroup>
    </SettingsSection>
  );
}
