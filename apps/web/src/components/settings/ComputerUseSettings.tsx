import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type SystemSettingsPane } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";

import { isElectron } from "../../env";
import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Shown in Settings and the app menu; the desktop holds it while computer use is on. */
const COMPUTER_USE_STOP_SHORTCUT_LABEL = "⌃⌥⌘⎋";

export function ComputerUseSettings() {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const environmentId = usePrimaryEnvironmentId();
  const environment = usePrimaryEnvironment();
  const understood = environment?.serverConfig?.environment.capabilities.computerUse === true;
  const { data: status } = useEnvironmentQuery(
    environmentId !== null && understood
      ? serverEnvironment.computerUseStatus({ environmentId, input: {} })
      : null,
    messages,
  );
  const canStop = useAtomValue(serverEnvironment.stopAgents.permissionAtom(environmentId));
  const stopAgents = useAtomCommand(serverEnvironment.stopAgents, {
    reportFailure: true,
  });
  const supported = status?.supported === true;

  const stop = async () => {
    if (environmentId === null) return;
    await stopAgents({ environmentId, input: {} });
    toastManager.add({ type: "success", title: gt`Computer use stopped` });
  };

  const openPane = (pane: SystemSettingsPane) => {
    void window.desktopBridge?.openSystemSettings(pane);
  };

  const allowed = settings.computerUseAllowedApps;
  const candidates = (status?.apps ?? []).filter(
    (app) => !allowed.some((entry) => entry.bundleId === app.bundleId),
  );

  const enableRow = (
    <SettingsRow
      serverScoped
      settingKeys={["enableAgentComputerUse"]}
      {...searchableSetting("agent-computer-use")}
      title={gt`Agent computer use`}
      description={
        isProjectScope
          ? gt`Allow agents in this project to read and control apps on this Mac. Applies when the agent session next starts.`
          : gt`Allow agents to read and control apps on this Mac, in the background, without moving your pointer. Each app asks you first. Projects can override it.`
      }
      resetAction={
        settings.enableAgentComputerUse !== DEFAULT_SERVER_SETTINGS.enableAgentComputerUse ? (
          <SettingResetButton
            ariaLabel={gt`Reset agent computer use to default`}
            onClick={() =>
              updateSettings({
                enableAgentComputerUse: DEFAULT_SERVER_SETTINGS.enableAgentComputerUse,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["enableAgentComputerUse"]}
          aria-label={gt`Agent computer use`}
          checked={settings.enableAgentComputerUse}
          onCheckedChange={(enabled) => updateSettings({ enableAgentComputerUse: enabled })}
        />
      }
    />
  );

  if (isProjectScope) {
    return (
      <SettingsSection id="browser-computer-use" title={gt`Computer use`}>
        {enableRow}
      </SettingsSection>
    );
  }

  if (status !== null && status !== undefined && !supported) {
    return (
      <SettingsSection id="browser-computer-use" title={gt`Computer use`}>
        <SettingsRow
          {...searchableSetting("agent-computer-use")}
          title={gt`Agent computer use`}
          description={gt`Computer use needs the T3 Code desktop app on macOS.`}
        />
      </SettingsSection>
    );
  }

  const permissionStatus = (granted: boolean) =>
    granted ? gt`Allowed` : gt({ context: "permission state" })`Not allowed`;

  return (
    <SettingsSection id="browser-computer-use" title={gt`Computer use`}>
      {enableRow}
      <SettingsRow
        {...searchableSetting("computer-use-permissions")}
        title={gt`Mac permissions`}
        description={gt`Accessibility lets agents read and press controls. Screen Recording lets them see a window. Turn on T3 Code in each list.`}
        status={
          status === null || status === undefined
            ? undefined
            : gt`Accessibility: ${{ accessibility: permissionStatus(status.accessibility) }} · Screen Recording: ${{ screenRecording: permissionStatus(status.screenRecording) }}`
        }
        control={
          isElectron && status ? (
            <div className="flex flex-wrap items-center gap-2">
              {status.accessibility ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => openPane("accessibility")}
                >
                  <T>Open Accessibility</T>
                </Button>
              )}
              {status.screenRecording ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => openPane("screen-recording")}
                >
                  <T>Open Screen Recording</T>
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["computerUseAllowedApps"]}
        {...searchableSetting("computer-use-allowed-apps")}
        title={gt`Always allowed apps`}
        description={gt`Agents use these without asking. Other apps ask the first time in each agent session.`}
        control={
          candidates.length > 0 ? (
            <Menu>
              <MenuTrigger
                render={<Button type="button" size="sm" variant="outline" />}
                aria-label={gt`Always allow an app`}
              >
                <PlusIcon />
                <T>Allow an app</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {candidates.map((app) => (
                  <MenuItem
                    key={app.bundleId}
                    onClick={() => updateSettings({ computerUseAllowedApps: [...allowed, app] })}
                  >
                    {app.name}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : undefined
        }
      >
        {allowed.length === 0 ? null : (
          <ul className="grid gap-1 text-xs">
            {allowed.map((app) => (
              <li key={app.bundleId} className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  <span className="font-medium text-foreground">{app.name}</span>
                  <span className="text-muted-foreground"> · {app.bundleId}</span>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() =>
                    updateSettings({
                      computerUseAllowedApps: allowed.filter(
                        (entry) => entry.bundleId !== app.bundleId,
                      ),
                    })
                  }
                >
                  {gt({ context: "verb, removes an app from the allow list" })`Remove`}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsRow>
      <SettingsRow
        serverScoped
        settingKeys={["computerUseAllowTerminals"]}
        {...searchableSetting("computer-use-terminals")}
        title={gt`Terminal apps`}
        description={gt`Let agents ask to control Terminal, iTerm, Ghostty and other terminals, which can run any command. Passwords, Keychain Access, password managers, System Settings and T3 Code are never allowed.`}
        control={
          <ScopedSwitch
            settingKeys={["computerUseAllowTerminals"]}
            aria-label={gt`Terminal apps`}
            checked={settings.computerUseAllowTerminals}
            onCheckedChange={(enabled) => updateSettings({ computerUseAllowTerminals: enabled })}
          />
        }
      />
      <SettingsRow
        {...searchableSetting("computer-use-stop")}
        title={gt`Stop computer use`}
        description={gt`Cancels what agents are doing in your apps, and they ask again before they continue. Shortcut: ${{ shortcut: COMPUTER_USE_STOP_SHORTCUT_LABEL }}, or Stop Agents in the T3 Code menu.`}
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canStop || !supported}
            onClick={() => void stop()}
          >
            {gt({ context: "verb, stops agents controlling Mac apps" })`Stop`}
          </Button>
        }
      />
    </SettingsSection>
  );
}
