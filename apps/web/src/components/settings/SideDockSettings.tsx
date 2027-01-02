import { useState } from "react";
import { T, useGT } from "gt-react";

import { SOCIAL_DOCK_APPS } from "../socialDock/socialDockApps";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsSearchTarget, SettingsSection } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const rowClassName =
  "flex items-center justify-between gap-3 px-3 py-3 first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20 sm:px-4";

export function SideDockSettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [clearing, setClearing] = useState(false);
  const socialDock = window.desktopBridge?.socialDock;

  async function clearSession() {
    if (!socialDock || clearing) return;
    setClearing(true);
    const cleared = await socialDock.clearStorageData().then(
      () => true,
      () => false,
    );
    if (cleared) {
      toastManager.add({ type: "success", title: gt`Side Dock session cleared` });
    } else {
      toastManager.add({ type: "error", title: gt`Could not clear the Side Dock session` });
    }
    setClearing(false);
  }

  return (
    <SettingsSection id="side-dock" title={gt`Side Dock`}>
      <SettingsSearchTarget id="enable-side-dock" className={rowClassName}>
        <span className="text-sm font-medium text-foreground">
          <T>Enable Side Dock</T>
        </span>
        <Switch
          size="sm"
          checked={settings.sideDockEnabled}
          onCheckedChange={(checked) => updateSettings({ sideDockEnabled: checked })}
          aria-label={gt`Enable Side Dock`}
        />
      </SettingsSearchTarget>
      {SOCIAL_DOCK_APPS.map(({ id, label, settingKey, Icon }) => (
        <div key={id} className={rowClassName}>
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="size-4.5 shrink-0 text-foreground/80" aria-hidden />
            <span className="truncate text-sm font-medium text-foreground">{label}</span>
          </div>
          <Switch
            size="sm"
            checked={settings[settingKey]}
            disabled={!settings.sideDockEnabled}
            onCheckedChange={(checked) => updateSettings({ [settingKey]: checked })}
            aria-label={label}
          />
        </div>
      ))}
      <SettingsSearchTarget id="clear-side-dock-session" className={rowClassName}>
        <p className="text-xs leading-normal text-muted-foreground/80">
          <T>
            Runs in an isolated local session, separate from PreviewManager and agent browser tools.
          </T>
        </p>
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          disabled={!socialDock || clearing}
          onClick={() => void clearSession()}
        >
          <T>Clear session</T>
        </Button>
      </SettingsSearchTarget>
    </SettingsSection>
  );
}
