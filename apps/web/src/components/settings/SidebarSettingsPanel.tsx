import { SettingsEnvironmentPicker } from "./SettingsScopeSentence";
import {
  DEFAULT_UNIFIED_SETTINGS,
  SidebarProjectSortOrder,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts/settings";
import { msg, useGT } from "gt-react";
import { useRef } from "react";

import { Switch } from "../ui/switch";
import { GitHubActivitySettingsRows } from "./GitHubActivitySettingsRows";
import { ScopedSwitch } from "./ScopedSwitch";
import { BetaBadge, DeviceSelectRow, DeviceSwitchRow } from "./SettingsFields";
import {
  isProjectGroupingEnabled,
  projectGroupingModeFromToggle,
  readLastEnabledProjectGroupingMode,
  rememberEnabledProjectGroupingMode,
} from "./SettingsPanels.logic";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { EmbeddedEnvironmentScope } from "./SettingsScopeContext";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const SIDEBAR_PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg("Manual"),
};
const PROJECT_ORDER_OPTIONS = SidebarProjectSortOrder.literals.map((value) => ({
  value,
  label: SIDEBAR_PROJECT_SORT_ORDER_LABELS[value],
}));

export function SidebarSettingsPanel() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const lastEnabledProjectGroupingMode = useRef<SidebarProjectGroupingMode>(
    readLastEnabledProjectGroupingMode(),
  );
  return (
    <SettingsPageContainer>
      <SettingsSection id="sidebar" title={gt`Layout`} hideTitle>
        <SidebarRowLayoutRow />
        <SidebarNavigationSettings />
        <DeviceSwitchRow
          id="working-shelf"
          settingKey="sidebarWorkingShelfEnabled"
          description={
            settings.boringSidebarEnabled && !settings.boringSidebarStatusSections
              ? gt`Has no effect while threads are in project folders.`
              : gt`Move running threads out of the inbox until they need you.`
          }
        />
        <SettingsRow
          {...setting("project-grouping")}
          description={gt`Combine copies of the same repository across machines.`}
          resetAction={
            settings.sidebarProjectGroupingMode !==
            DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode ? (
              <SettingResetButton
                ariaLabel={gt`Reset project grouping to default`}
                onClick={() =>
                  updateSettings({
                    sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={isProjectGroupingEnabled(settings.sidebarProjectGroupingMode)}
              onCheckedChange={(checked) => {
                if (!checked && settings.sidebarProjectGroupingMode !== "separate") {
                  lastEnabledProjectGroupingMode.current = settings.sidebarProjectGroupingMode;
                  rememberEnabledProjectGroupingMode(settings.sidebarProjectGroupingMode);
                }
                updateSettings({
                  sidebarProjectGroupingMode: projectGroupingModeFromToggle(
                    checked,
                    lastEnabledProjectGroupingMode.current,
                  ),
                });
              }}
              aria-label={setting("project-grouping").title}
            />
          }
        />
        <DeviceSelectRow
          id="project-order"
          settingKey="sidebarProjectSortOrder"
          description={gt`In the project picker and the command palette.`}
          options={PROJECT_ORDER_OPTIONS}
        />
        <GitHubActivitySettingsRows />
      </SettingsSection>
      <SettingsSection {...subsection("sidebar-groups")}>
        <DeviceSwitchRow
          id="boring-sidebar"
          settingKey="boringSidebarEnabled"
          badge={<BetaBadge />}
          description={gt`Threads sit in project folders. Pinned threads stay on top, snoozed and settled ones below.`}
        />
        {settings.boringSidebarEnabled ? (
          <>
            <DeviceSwitchRow
              id="boring-sidebar-status-sections"
              settingKey="boringSidebarStatusSections"
              badge={<BetaBadge />}
              description={gt`Threads that need you or are running move above the folders, then go back.`}
            />
            <DeviceSwitchRow
              id="boring-sidebar-multiline"
              settingKey="boringSidebarMultilineRows"
              badge={<BetaBadge />}
              description={gt`The title, then the items you put on the thread rows above.`}
            />
          </>
        ) : null}
        <EmbeddedEnvironmentScope>
          <ThreadGroupsRow />
        </EmbeddedEnvironmentScope>
        <DeviceSwitchRow
          id="thread-group-tint"
          settingKey="sidebarThreadGroupTint"
          badge={<BetaBadge />}
          description={gt`Tints a group and its threads with the color of its icon.`}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function ThreadGroupsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-groups")}
      badge={<BetaBadge />}
      settingKeys={["threadGroupsEnabled"]}
      status={<SettingsEnvironmentPicker />}
      description={gt`Group threads from their right-click menu. Forks and threads an agent starts join on their own.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupsEnabled"]}
          checked={settings.threadGroupsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadGroupsEnabled: Boolean(checked) })}
          aria-label={gt`Thread groups`}
        />
      }
    />
  );
}
