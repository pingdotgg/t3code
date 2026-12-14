/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { ScopedSwitch } from "~/components/settings/ScopedSwitch";
import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";

const KEYS = ["automaticServerUpdates"] as const;

export function AutomaticUpdatesRow({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <SettingsRow
      serverScoped
      settingKeys={KEYS}
      title="Update Moorage Next automatically"
      description="Install new versions of the Moorage Next server on the selected computers by themselves, once no agent is working. A version that does not start is undone."
      resetAction={
        enabled !== DEFAULT_UNIFIED_SETTINGS.automaticServerUpdates ? (
          <SettingResetButton
            ariaLabel="Reset automatic updates to default"
            onClick={() => onChange(DEFAULT_UNIFIED_SETTINGS.automaticServerUpdates)}
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={KEYS}
          checked={enabled}
          onCheckedChange={(checked) => onChange(Boolean(checked))}
          aria-label="Update Moorage Next automatically"
        />
      }
    />
  );
}
