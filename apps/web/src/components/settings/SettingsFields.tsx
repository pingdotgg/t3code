import { DEFAULT_UNIFIED_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { T, useGT, useMessages, type Msg } from "gt-react";
import type { ReactNode } from "react";

import { Badge } from "../ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting, type SettingsSearchItemId } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type ClientSettingKey<Value> = {
  [Key in keyof ClientSettings]-?: ClientSettings[Key] extends Value ? Key : never;
}[keyof ClientSettings];

/** Marks a feature that is still being tried out, wherever its switch lives. */
export function BetaBadge() {
  return (
    <Badge variant="secondary">
      <T>Beta</T>
    </Badge>
  );
}

/** A switch for a setting this device keeps. */
export function DeviceSwitchRow({
  id,
  settingKey,
  label,
  ...row
}: {
  readonly id: SettingsSearchItemId;
  readonly settingKey: ClientSettingKey<boolean>;
  /** The control's accessible name, when the title is too short to stand alone. */
  readonly label?: string;
  /** Replaces the search title where the section already gives the context. */
  readonly title?: string;
  readonly description?: ReactNode;
  readonly badge?: ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const setting = useSearchableSetting()(id);
  const checked = useScopedSettings((settings) => settings[settingKey]);
  const updateSettings = useUpdateScopedSettings();
  const fallback = DEFAULT_UNIFIED_SETTINGS[settingKey];
  return (
    <SettingsRow
      {...setting}
      {...row}
      devicePreference
      resetAction={
        checked === fallback ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ title: setting.title }} to default`}
            onClick={() => updateSettings({ [settingKey]: fallback })}
          />
        )
      }
      control={
        <Switch
          checked={checked}
          onCheckedChange={(next) => updateSettings({ [settingKey]: Boolean(next) })}
          aria-label={label ?? setting.title}
        />
      }
    />
  );
}

export interface DeviceSelectOption<Value extends string> {
  readonly value: Value;
  readonly label: string | Msg;
}

/** A select for a setting this device keeps. */
export function DeviceSelectRow<Key extends ClientSettingKey<string>>({
  id,
  settingKey,
  options,
  label,
  icon,
  ...row
}: {
  readonly id: SettingsSearchItemId;
  readonly settingKey: Key;
  readonly options: ReadonlyArray<DeviceSelectOption<ClientSettings[Key] & string>>;
  readonly label?: string;
  /** Goes before the chosen value. */
  readonly icon?: ReactNode;
  /** Replaces the search title where the section already gives the context. */
  readonly title?: string;
  readonly description?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting()(id);
  const value: string = useScopedSettings((settings) => settings[settingKey]);
  const updateSettings = useUpdateScopedSettings();
  const fallback = DEFAULT_UNIFIED_SETTINGS[settingKey];
  const selected = options.find((option) => option.value === value);
  return (
    <SettingsRow
      {...setting}
      {...row}
      devicePreference
      resetAction={
        value === fallback ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ title: setting.title }} to default`}
            onClick={() => updateSettings({ [settingKey]: fallback })}
          />
        )
      }
      control={
        <Select
          value={value}
          onValueChange={(next) => {
            const option = options.find((candidate) => candidate.value === next);
            if (option) updateSettings({ [settingKey]: option.value });
          }}
        >
          <SelectTrigger size="sm" aria-label={label ?? setting.title}>
            {icon}
            <SelectValue>{selected ? m(selected.label) : null}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
