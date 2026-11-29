import { useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { formatTimeOfDay, parseTimeOfDay, resolveHour12 } from "../timestampFormat";
import { Input, type InputProps } from "./ui/input";

// A native time field takes 12- or 24-hour from the browser's locale, which the Time format
// setting cannot change, so it is only used when the two agree.
const browserHour12 =
  new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 ?? false;

type TimeInputProps = Omit<InputProps, "type" | "value" | "onChange" | "nativeInput"> & {
  readonly value: string;
  /** `HH:MM`, or `""` while the field does not hold a whole time, like a native time field. */
  readonly onChange: (value: string) => void;
};

/** An `HH:MM` field shown in the user's Time format. */
export function TimeInput({ value, onChange, onBlur, ...props }: TimeInputProps) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [draft, setDraft] = useState<string | null>(null);

  if (resolveHour12(timestampFormat) === browserHour12) {
    return (
      <Input
        {...props}
        nativeInput
        type="time"
        value={value}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <Input
      {...props}
      nativeInput
      type="text"
      autoComplete="off"
      aria-invalid={draft !== null && parseTimeOfDay(draft) === null ? true : undefined}
      value={draft ?? formatTimeOfDay(value, timestampFormat)}
      onChange={(event) => {
        setDraft(event.target.value);
        onChange(parseTimeOfDay(event.target.value) ?? "");
      }}
      onBlur={(event) => {
        if (parseTimeOfDay(event.target.value) !== null) setDraft(null);
        onBlur?.(event);
      }}
    />
  );
}
