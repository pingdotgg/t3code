import { DayBarPosition } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Input } from "../ui/input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const NO_GROUPING = { useGrouping: false } as const;

/** The day bar's placement, working hours and meeting filters; each is saved on this device. */
export function DayBarSettingsSection() {
  const gt = useGT();
  return (
    <SettingsSection id="day-bar" title={gt`Day bar`}>
      <PositionRow />
      <HoursRow />
      <KeywordsRow
        id="day-bar-show-only"
        settingKey="dayBarShowOnly"
        description={gt`Show only meetings whose title or calendar holds one of these words. Separate words with commas; leave empty to show all.`}
        label={gt`Only these meetings`}
      />
      <KeywordsRow
        id="day-bar-hide"
        settingKey="dayBarHide"
        description={gt`Leave out meetings whose title or calendar holds one of these words, such as lunch or focus.`}
        label={gt`Hide these meetings`}
      />
      <ToggleRow
        id="day-bar-hide-canceled"
        settingKey="dayBarHideCanceled"
        description={gt`Leave canceled meetings off the bar.`}
        label={gt`Hide canceled meetings`}
      />
      <ToggleRow
        id="day-bar-percent"
        settingKey="dayBarShowPercent"
        description={gt`Write the share of the working day gone inside the bar.`}
        label={gt`Show percentage`}
      />
    </SettingsSection>
  );
}

function PositionRow() {
  const searchableSetting = useSearchableSetting();
  const position = useScopedSettings((settings) => settings.dayBarPosition);
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const names: Record<DayBarPosition, string> = {
    top: gt`Top`,
    bottom: gt`Bottom`,
    left: gt`Left`,
    right: gt`Right`,
    hidden: gt`Hidden`,
  };
  return (
    <SettingsRow
      {...searchableSetting("day-bar-position")}
      devicePreference
      description={gt`Where the working-day strip sits. Left and right draw it vertically.`}
      control={
        <Select
          value={position}
          onValueChange={(value) => {
            if (value !== null) updateSettings({ dayBarPosition: value as DayBarPosition });
          }}
        >
          <SelectTrigger aria-label={gt`Day bar position`} className="w-32" size="sm">
            <SelectValue>{names[position]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {DayBarPosition.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {names[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function HoursRow() {
  const searchableSetting = useSearchableSetting();
  const start = useScopedSettings((settings) => settings.dayBarWorkStartHour);
  const end = useScopedSettings((settings) => settings.dayBarWorkEndHour);
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const field = (
    value: number,
    min: number,
    max: number,
    label: string,
    save: (hour: number) => void,
  ) => (
    <div className="w-20">
      <NumberField
        value={value}
        min={min}
        max={max}
        format={NO_GROUPING}
        size="sm"
        onValueCommitted={(next) => {
          if (next === null || !Number.isInteger(next) || next === value) return;
          save(next);
        }}
      >
        <NumberFieldGroup>
          <NumberFieldInput aria-label={label} onKeyDown={commitNumberFieldOnEnter} />
        </NumberFieldGroup>
      </NumberField>
    </div>
  );
  return (
    <SettingsRow
      {...searchableSetting("day-bar-hours")}
      devicePreference
      description={gt`The hours the bar counts as your working day, from 0 to 24. After the end it shows the extra time in red.`}
      control={
        <div className="flex items-center gap-2">
          {field(start, 0, Math.max(0, end - 1), gt`Day starts at hour`, (hour) =>
            updateSettings({ dayBarWorkStartHour: hour }),
          )}
          <span aria-hidden className="text-muted-foreground">
            –
          </span>
          {field(end, start + 1, 24, gt`Day ends at hour`, (hour) =>
            updateSettings({ dayBarWorkEndHour: hour }),
          )}
        </div>
      }
    />
  );
}

function KeywordsRow(props: {
  readonly id: "day-bar-show-only" | "day-bar-hide";
  readonly settingKey: "dayBarShowOnly" | "dayBarHide";
  readonly description: string;
  readonly label: string;
}) {
  const searchableSetting = useSearchableSetting();
  const saved = useScopedSettings((settings) => settings[props.settingKey]);
  const updateSettings = useUpdateScopedSettings();
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== saved) updateSettings({ [props.settingKey]: draft });
    setDraft(null);
  };
  return (
    <SettingsRow
      {...searchableSetting(props.id)}
      devicePreference
      description={props.description}
      control={
        <Input
          aria-label={props.label}
          className="w-56"
          size="sm"
          value={draft ?? saved}
          maxLength={500}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      }
    />
  );
}

function ToggleRow(props: {
  readonly id: "day-bar-hide-canceled" | "day-bar-percent";
  readonly settingKey: "dayBarHideCanceled" | "dayBarShowPercent";
  readonly description: string;
  readonly label: string;
}) {
  const searchableSetting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings[props.settingKey]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting(props.id)}
      devicePreference
      description={props.description}
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ [props.settingKey]: Boolean(checked) })}
          aria-label={props.label}
        />
      }
    />
  );
}
