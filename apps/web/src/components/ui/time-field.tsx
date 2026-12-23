import {
  parseTimeInput,
  stepTime,
  timePeriodLabels,
  timeSegmentAt,
} from "@t3tools/client-runtime/time-field";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useState } from "react";
import { flushSync } from "react-dom";

import { useClientSettings } from "~/hooks/useSettings";
import { formatTimeOfDay, timeOfDayParts } from "~/timestampFormat";
import { Button } from "./button";
import type { InputProps } from "./input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

type TimeFieldProps = Omit<
  InputProps,
  "value" | "defaultValue" | "onChange" | "type" | "className"
> & {
  className?: string;
  /** `HH:MM`, or `""` for no time. */
  value: string;
  /** Called when an edit is finished: with `HH:MM`, or `""` when the text is not a time. */
  onValueChange: (value: string) => void;
};

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const MINUTES = Array.from({ length: 60 }, (_, minute) => minute);
const pad = (value: number) => String(value).padStart(2, "0");

function centerInColumn(choice: HTMLElement | null) {
  const column = choice?.parentElement;
  if (!choice || !column) return;
  column.scrollTop = choice.offsetTop - (column.clientHeight - choice.offsetHeight) / 2;
}

/** The hours, minutes and, on a 12-hour clock, AM and PM to pick with the pointer. */
function TimeChoices(props: {
  value: string;
  timestampFormat: TimestampFormat;
  onValueChange: (value: string) => void;
}) {
  const gt = useGT();
  // Picking a part of no time starts from midnight.
  const time = props.value || "00:00";
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(3, 5));
  const parts = (value: string) => timeOfDayParts(value, props.timestampFormat);
  const hour12 = parts(time).dayPeriod !== undefined;
  const halfDay = hour12 ? hour - (hour % 12) : 0;
  const column = "relative flex max-h-56 flex-col gap-0.5 overflow-y-auto";
  return (
    <div className="flex gap-1">
      <div role="group" aria-label={gt`Hours`} className={column}>
        {HOURS.slice(halfDay, hour12 ? halfDay + 12 : 24).map((choice) => (
          <Button
            key={choice}
            ref={choice === hour ? centerInColumn : undefined}
            size="xs"
            variant={choice === hour ? "default" : "ghost"}
            aria-pressed={choice === hour}
            onClick={() => props.onValueChange(`${pad(choice)}:${pad(minute)}`)}
          >
            {parts(`${pad(choice)}:00`).hour}
          </Button>
        ))}
      </div>
      <div role="group" aria-label={gt`Minutes`} className={column}>
        {MINUTES.map((choice) => (
          <Button
            key={choice}
            ref={choice === minute ? centerInColumn : undefined}
            size="xs"
            variant={choice === minute ? "default" : "ghost"}
            aria-pressed={choice === minute}
            onClick={() => props.onValueChange(`${pad(hour)}:${pad(choice)}`)}
          >
            {parts(`00:${pad(choice)}`).minute}
          </Button>
        ))}
      </div>
      {hour12 ? (
        <div className={column}>
          {[0, 12].map((choice) => (
            <Button
              key={choice}
              size="xs"
              variant={choice === halfDay ? "default" : "ghost"}
              aria-pressed={choice === halfDay}
              onClick={() => props.onValueChange(`${pad((hour % 12) + choice)}:${pad(minute)}`)}
            >
              {parts(`${pad(choice + 9)}:00`).dayPeriod}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A time of day shown, typed and picked on the clock the app is set to, unlike a native time
 * input, which follows the browser.
 */
function TimeField({
  value,
  onValueChange,
  onBlur,
  onKeyDown,
  className,
  ...props
}: TimeFieldProps) {
  const gt = useGT();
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
    <InputGroup className={className}>
      <InputGroupInput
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
      <InputGroupAddon align="inline-end">
        <Popover>
          <PopoverTrigger
            render={<Button size="icon-xs" variant="ghost" disabled={props.disabled} />}
            aria-label={gt`Choose time`}
          >
            <ClockIcon />
          </PopoverTrigger>
          <PopoverPopup align="end" padding="compact" aria-label={gt`Choose time`}>
            <TimeChoices
              value={value}
              timestampFormat={timestampFormat}
              onValueChange={(next) => {
                setDraft(null);
                if (next !== value) onValueChange(next);
              }}
            />
          </PopoverPopup>
        </Popover>
      </InputGroupAddon>
    </InputGroup>
  );
}

export { TimeField };
