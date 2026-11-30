import { useGT } from "gt-react";

import { ScopedSwitch } from "~/components/settings/ScopedSwitch";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { DraftInput } from "~/components/ui/draft-input";

// Fork: picks the engine behind server-run browser tabs; see apps/server/src/preview/fork/obscuraEngine.ts.
export function TandemObscuraBrowserSettings() {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (scope.kind === "project" || scope.kind === "checkout") return null;
  const { enabled, binaryPath } = settings.obscuraBrowser;

  return (
    <SettingsSection id="browser-obscura" title={gt("Engine")}>
      <SettingsRow
        serverScoped
        settingKeys={["obscuraBrowser"]}
        title={gt("Use Obscura")}
        description={gt(
          "Run browser tabs on the Obscura headless browser instead of Chromium, in the desktop app too. Uses Chromium while Obscura is not installed. Applies to new tabs; logins are not saved between restarts.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["obscuraBrowser"]}
            aria-label={gt("Use Obscura")}
            checked={enabled}
            onCheckedChange={(next) => updateSettings({ obscuraBrowser: { enabled: next } })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["obscuraBrowser"]}
        title={gt("Obscura binary path")}
        description={gt("Leave empty to use ~/.local/bin/obscura.")}
        control={
          <DraftInput
            nativeInput
            size="sm"
            className="w-full sm:w-64"
            aria-label={gt("Obscura binary path")}
            placeholder="~/.local/bin/obscura"
            autoCapitalize="none"
            spellCheck={false}
            value={binaryPath}
            onCommit={(next) => updateSettings({ obscuraBrowser: { binaryPath: next.trim() } })}
          />
        }
      />
    </SettingsSection>
  );
}
