import {
  parseTimeInput,
  stepTime,
  timePeriodLabels,
  timeSegmentAt,
} from "@t3tools/client-runtime/time-field";
import { useState } from "react";
import { flushSync } from "react-dom";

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

  const format = (time: string) => formatTimeOfDay(time, timestampFormat);
  const parse = (typed: string) => parseTimeInput(typed, timePeriodLabels(format), value);

  const commit = () => {
    if (text === null) return;
    const next = parse(text) ?? "";
    // Text that is not a time stays to be corrected, where the owner takes the empty value.
    setDraft(next === "" && text.trim() !== "" ? { text, value: next, rejected: true } : null);
    if (next !== value) onValueChange(next);
  };

  // Arrow keys step the part under the caret and keep it selected, as a native time input does.
  const step = (input: HTMLInputElement, delta: 1 | -1) => {
    const time = text === null ? value : parse(text);
    if (!time) return;
    const caret = input.selectionStart ?? 0;
    const { segment } = timeSegmentAt(input.value, caret);
    const labels = timePeriodLabels(format);
    const next = stepTime(time, segment, delta, labels.am !== labels.pm);
    // The new time has to be in the field before its stepped part can be selected.
    flushSync(() => {
      setDraft(null);
      if (next !== value) onValueChange(next);
    });
    const stepped = timeSegmentAt(input.value, Math.min(caret, input.value.length));
    if (stepped.segment === segment) input.setSelectionRange(stepped.start, stepped.end);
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
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          step(event.currentTarget, event.key === "ArrowUp" ? 1 : -1);
        }
        onKeyDown?.(event);
      }}
    />
  );
}

export { TimeField };
