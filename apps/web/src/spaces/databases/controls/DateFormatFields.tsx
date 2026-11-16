import { msg, T, useGT } from "gt-react";
import type { SpaceKnownDatabaseProperty } from "@t2code/contracts/spaces";

import { OptionSelect } from "./OptionSelect";
import { nextConfig, type ConfigObject } from "./propertyConfig";

type DateProperty = Extract<
  SpaceKnownDatabaseProperty,
  { type: "date" | "created_time" | "last_edited_time" }
>;

const DATE_FORMATS = [
  { value: "full", label: msg("Full date") },
  { value: "short", label: msg("Short date") },
  { value: "mdy", label: msg("Month/Day/Year") },
  { value: "dmy", label: msg("Day/Month/Year") },
  { value: "ymd", label: msg("Year/Month/Day") },
  { value: "relative", label: msg("Relative") },
] as const;
const TIME_FORMATS = [
  { value: "12h", label: msg("12 hour") },
  { value: "24h", label: msg("24 hour") },
  { value: "hidden", label: msg("Hidden") },
] as const;

export function DateFormatFields({
  known,
  disabled,
  onConfig,
}: {
  readonly known: DateProperty;
  readonly disabled: boolean;
  readonly onConfig: (config: ConfigObject) => void;
}) {
  const gt = useGT();

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          <T>Date format</T>
        </span>
        <OptionSelect
          label={gt`Date format`}
          value={known.config.dateFormat ?? "full"}
          choices={DATE_FORMATS}
          disabled={disabled}
          onChange={(dateFormat) => onConfig(nextConfig(known, { dateFormat }))}
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          <T>Time format</T>
        </span>
        <OptionSelect
          label={gt`Time format`}
          value={known.config.timeFormat ?? "12h"}
          choices={TIME_FORMATS}
          disabled={disabled}
          onChange={(timeFormat) => onConfig(nextConfig(known, { timeFormat }))}
        />
      </div>
    </div>
  );
}
