import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useUiTranslation } from "../../hooks/useUiTranslation";

import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsNumberStepper } from "./SettingsNumberStepper";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function RemoteBranchDisplayDaysRow() {
  const key = "remoteBranchDisplayDays";
  const t = useUiTranslation();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed([key]);
  const writable = useScopedSettingsWriteAllowed();
  const update = useUpdateScopedSettings();
  const setting = useSearchableSetting()("remote-branch-display-days");
  return (
    <SettingsRow
      serverScoped
      settingKeys={[key]}
      {...setting}
      description={t(
        "Show remote branches with commits in the last N days. Default: {days} days. Use 0 for no age limit. Local and default branches remain visible.",
        { days: DEFAULT_UNIFIED_SETTINGS.remoteBranchDisplayDays },
      )}
      resetAction={
        mixed || settings[key] !== DEFAULT_UNIFIED_SETTINGS[key] ? (
          <SettingResetButton
            label={setting.title}
            onClick={() => update({ [key]: DEFAULT_UNIFIED_SETTINGS[key] })}
          />
        ) : null
      }
      control={
        <SettingsNumberStepper
          value={mixed ? null : settings[key]}
          min={0}
          step={1}
          disabled={!writable}
          ariaLabel={t(setting.title)}
          decrementLabel={t("Decrease {label}", { label: t(setting.title) })}
          incrementLabel={t("Increase {label}", { label: t(setting.title) })}
          placeholder={mixed ? t("Mixed") : undefined}
          unit={t("days")}
          onValueChange={(value) => {
            if (value !== null && Number.isSafeInteger(value) && value >= 0)
              update({ [key]: value });
          }}
        />
      }
    />
  );
}

export function HideMergedRemoteBranchesRow() {
  const key = "hideMergedRemoteBranches";
  const t = useUiTranslation();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed([key]);
  const update = useUpdateScopedSettings();
  const setting = useSearchableSetting()("hide-merged-remote-branches");
  return (
    <SettingsRow
      serverScoped
      settingKeys={[key]}
      {...setting}
      description={t(
        "Hide remote branches already merged into main or master. Local and default branches remain visible.",
      )}
      resetAction={
        mixed || settings[key] !== DEFAULT_UNIFIED_SETTINGS[key] ? (
          <SettingResetButton
            label={setting.title}
            onClick={() => update({ [key]: DEFAULT_UNIFIED_SETTINGS[key] })}
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={[key]}
          checked={settings[key]}
          onCheckedChange={(checked) => update({ [key]: Boolean(checked) })}
          aria-label={t(setting.title)}
        />
      }
    />
  );
}

export function MainBranchOnlyRow({ childWorktree = false }: { childWorktree?: boolean }) {
  const key = childWorktree ? "childWorktreesMainBranchOnly" : "newWorktreesMainBranchOnly";
  const t = useUiTranslation();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed([key]);
  const update = useUpdateScopedSettings();
  const setting = useSearchableSetting()(
    childWorktree ? "child-worktree-main-branch-only" : "worktree-main-branch-only",
  );
  return (
    <SettingsRow
      serverScoped
      settingKeys={[key]}
      {...setting}
      resetAction={
        mixed || settings[key] !== DEFAULT_UNIFIED_SETTINGS[key] ? (
          <SettingResetButton
            label={setting.title}
            onClick={() => update({ [key]: DEFAULT_UNIFIED_SETTINGS[key] })}
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={[key]}
          checked={settings[key]}
          onCheckedChange={(checked) => update({ [key]: Boolean(checked) })}
          aria-label={t(setting.title)}
        />
      }
    />
  );
}
