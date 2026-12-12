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

type ComputerBooleanSettingKey =
  | "enableAgentComputerAccess"
  | "computerUseAllowAllApps"
  | "enableComputerScreenCapture";

function ComputerBooleanRow(props: {
  readonly searchId: Parameters<ReturnType<typeof useSearchableSetting>>[0];
  readonly settingKey: ComputerBooleanSettingKey;
  readonly description: string;
  readonly ariaLabel: string;
  readonly resetAriaLabel: string;
  readonly disabled: boolean;
}) {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const searchableSetting = useSearchableSetting();
  const mixed = useScopedSettingsMixed([props.settingKey]);
  const defaultValue = DEFAULT_SERVER_SETTINGS[props.settingKey];
  const checked = settings[props.settingKey];

  return (
    <SettingsRow
      {...searchableSetting(props.searchId)}
      serverScoped
      settingKeys={[props.settingKey]}
      description={props.description}
      resetAction={
        !props.disabled && (mixed || checked !== defaultValue) ? (
          <SettingResetButton
            ariaLabel={props.resetAriaLabel}
            onClick={() => updateSettings({ [props.settingKey]: defaultValue })}
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={[props.settingKey]}
          disabled={props.disabled}
          checked={checked}
          aria-label={props.ariaLabel}
          onCheckedChange={(next) => updateSettings({ [props.settingKey]: Boolean(next) })}
        />
      }
    />
  );
}

export function ComputerUseSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();

  const mixedAllowAllApps = useScopedSettingsMixed(["computerUseAllowAllApps"]);
  const mixedAllowedApps = useScopedSettingsMixed(["computerUseAllowedApps"]);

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
        <ComputerBooleanRow
          searchId="agent-computer-access"
          settingKey="enableAgentComputerAccess"
          description={gt`Let agents read and operate allowed Mac apps on this machine in the background, also when you connect remotely. macOS must grant T3 Code Accessibility permission. Applies when the agent session next starts.`}
          ariaLabel={gt`Agent computer access`}
          resetAriaLabel={gt`Reset agent computer access to default`}
          disabled={macOsUnavailable}
        />
        <ComputerBooleanRow
          searchId="computer-all-apps"
          settingKey="computerUseAllowAllApps"
          description={gt`Let agents open, read, and control any Mac app on this machine, including apps installed later. Turn this off to allow only the list below.`}
          ariaLabel={gt`Allow all computer apps`}
          resetAriaLabel={gt`Reset allow all computer apps to default`}
          disabled={macOsUnavailable}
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
        <ComputerBooleanRow
          searchId="computer-screen-capture"
          settingKey="enableComputerScreenCapture"
          description={gt`Let agents capture an allowed app's window, even behind other windows. Also needs macOS Screen Recording permission. Keep off for text-only control.`}
          ariaLabel={gt`Allow computer screen captures`}
          resetAriaLabel={gt`Reset allow computer screen captures to default`}
          disabled={macOsUnavailable}
        />
      </SettingsUnavailableGroup>
    </SettingsSection>
  );
}
