import { DEFAULT_UNIFIED_SETTINGS, type MemoryMonitorMode } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const MEMORY_MONITOR_MODE_LABELS: Record<MemoryMonitorMode, string> = {
  off: msg("Off"),
  warn: msg("Warn agents"),
  limit: msg("Warn and limit"),
};

export function MemoryMonitorSettingsRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["memoryMonitorMode"]);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["memoryMonitorMode"]}
      {...setting("memory-monitor")}
      description={gt`Warn messages the agent whose test run, build or dev server is using too much memory. Limit also stops that run when the machine is about to run out. Only processes started by The Hub's agents are ever stopped.`}
      resetAction={
        settings.memoryMonitorMode !== DEFAULT_UNIFIED_SETTINGS.memoryMonitorMode ? (
          <SettingResetButton
            ariaLabel={gt`Reset memory monitor to default`}
            onClick={() =>
              updateSettings({
                memoryMonitorMode: DEFAULT_UNIFIED_SETTINGS.memoryMonitorMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mixed ? null : settings.memoryMonitorMode}
          onValueChange={(value) => {
            if (value === "off" || value === "warn" || value === "limit") {
              updateSettings({ memoryMonitorMode: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Memory monitor`}>
            <SelectValue>
              {(value: MemoryMonitorMode | null) =>
                value === null ? gt`Mixed` : m(MEMORY_MONITOR_MODE_LABELS[value])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem hideIndicator value="off">
              {m(MEMORY_MONITOR_MODE_LABELS.off)}
            </SelectItem>
            <SelectItem hideIndicator value="warn">
              {m(MEMORY_MONITOR_MODE_LABELS.warn)}
            </SelectItem>
            <SelectItem hideIndicator value="limit">
              {m(MEMORY_MONITOR_MODE_LABELS.limit)}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
