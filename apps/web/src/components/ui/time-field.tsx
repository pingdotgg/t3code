import { parseTimeInput, timePeriodLabels } from "@t3tools/client-runtime/time-field";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatTimeOfDay } from "~/timestampFormat";
import { Input, type InputProps } from "./input";

type TimeFieldProps = Omit<InputProps, "value" | "defaultValue" | "onChange" | "type"> & {
  /** `HH:MM`, or `""` for no time. */
  value: string;
  /** Called when an edit is finished: with `HH:MM`, or `""` when the text is not a time. */
  onValueChange: (value: string) => void;
};

/** A time of day typed and shown on the clock the app is set to, unlike a native time input. */
function TimeField({ value, onValueChange, onBlur, onKeyDown, ...props }: TimeFieldProps) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // The text belongs to the value it would leave behind, so any other value replaces it.
  const [draft, setDraft] = useState<{ text: string; value: string; rejected: boolean } | null>(
    null,
  );
  const edit = draft?.value === value ? draft : null;
  const text = edit?.text ?? null;

  const commit = () => {
    if (text === null) return;
    const format = (time: string) => formatTimeOfDay(time, timestampFormat);
    const next = parseTimeInput(text, timePeriodLabels(format)) ?? "";
    // Text that is not a time stays to be corrected, where the owner takes the empty value.
    setDraft(next === "" && text.trim() !== "" ? { text, value: next, rejected: true } : null);
    if (next !== value) onValueChange(next);
  };

  return (
    <Input
      nativeInput
      autoComplete="off"
      spellCheck={false}
      placeholder={formatTimeOfDay("09:00", timestampFormat)}
      {...props}
      aria-invalid={edit?.rejected || undefined}
      value={text ?? (value === "" ? "" : formatTimeOfDay(value, timestampFormat))}
      onChange={(event) => setDraft({ text: event.target.value, value, rejected: false })}
      onBlur={(event) => {
        commit();
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        // Before a surrounding form submits on Enter, so it reads the typed time.
        if (event.key === "Enter") commit();
        onKeyDown?.(event);
      }}
    />
  );
}

export { TimeField };
