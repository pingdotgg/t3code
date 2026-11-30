import { DEFAULT_SERVER_SETTINGS, type FileManagerSource } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function FileManagerSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedCommand = useScopedSettingsMixed(["fileManagerCommand"]);
  const mixedTerminal = useScopedSettingsMixed(["fileManagerRunsInTerminal"]);
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fileManagerSetting !== true,
    )
  ) {
    return null;
  }

  const sourceLabels: Record<Exclude<FileManagerSource, "setting">, string> = {
    compositor: gt("your desktop's keyboard shortcuts"),
    "os-default": gt("the system default for folders"),
    fallback: gt("the installed apps"),
  };
  // Each machine detects its own file manager, so only a single machine has one to show.
  const detected =
    connectedEnvironments.length === 1 ? connectedEnvironments[0]?.serverConfig?.fileManager : null;
  const commandDescription =
    detected != null && detected.source !== "setting"
      ? gt(
          "Opens folders in {app}, found in {source}. Enter a command to use another app; the folder is passed as its last argument.",
          { app: detected.name, source: sourceLabels[detected.source] },
        )
      : gt(
          'Command that opens folders on this machine, such as nautilus or "C:\\Tools\\Files.exe". The folder is passed as its last argument. Leave empty to detect it.',
        );

  return (
    <SettingsSection id="file-manager" title={gt("File manager")}>
      <SettingsRow
        serverScoped
        settingKeys={["fileManagerCommand"]}
        {...setting("file-manager-command")}
        description={commandDescription}
        resetAction={
          mixedCommand ||
          settings.fileManagerCommand !== DEFAULT_SERVER_SETTINGS.fileManagerCommand ? (
            <SettingResetButton
              ariaLabel={gt("Reset file manager to detected")}
              onClick={() =>
                updateSettings({ fileManagerCommand: DEFAULT_SERVER_SETTINGS.fileManagerCommand })
              }
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-72"
            value={mixedCommand ? "" : settings.fileManagerCommand}
            onCommit={(next) => updateSettings({ fileManagerCommand: next })}
            placeholder={
              mixedCommand
                ? gt("Mixed")
                : (detected?.name ??
                  gt("Detected", { $context: "placeholder, the file manager found automatically" }))
            }
            spellCheck={false}
            aria-label={gt("File manager command")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["fileManagerRunsInTerminal"]}
        {...setting("file-manager-terminal")}
        description={gt(
          "Open the command above inside this machine's terminal, for terminal file managers such as yazi.",
        )}
        resetAction={
          mixedTerminal ||
          settings.fileManagerRunsInTerminal !==
            DEFAULT_SERVER_SETTINGS.fileManagerRunsInTerminal ? (
            <SettingResetButton
              ariaLabel={gt("Reset runs in a terminal to default")}
              onClick={() =>
                updateSettings({
                  fileManagerRunsInTerminal: DEFAULT_SERVER_SETTINGS.fileManagerRunsInTerminal,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["fileManagerRunsInTerminal"]}
            checked={settings.fileManagerRunsInTerminal}
            disabled={settings.fileManagerCommand === "" && !mixedCommand}
            onCheckedChange={(checked) =>
              updateSettings({ fileManagerRunsInTerminal: Boolean(checked) })
            }
            aria-label={gt("Runs in a terminal")}
          />
        }
      />
    </SettingsSection>
  );
}
