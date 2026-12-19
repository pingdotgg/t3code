import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useGT } from "gt-react";
import { ClockIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatTimeOfDay, parseTimeOfDay, timeOfDayReading } from "~/timestampFormat";

import { Button } from "./button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

const HOURS_24 = Array.from({ length: 24 }, (_, hour) => hour);
const HOURS_12 = [12, ...Array.from({ length: 11 }, (_, index) => index + 1)];
const MINUTES = Array.from({ length: 60 }, (_, minute) => minute);

function toTimeOfDay(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function splitTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

type TimeInputProps = {
  /** "HH:MM" on the 24-hour clock, or "" for no time yet. */
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly id?: string | undefined;
  readonly size?: "sm" | "default" | undefined;
  readonly className?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
};

/**
 * A time-of-day field that follows the app's 12/24-hour setting. The native time input
 * follows the operating system's region instead, and its picker ignores the app theme.
 */
export function TimeInput({
  value,
  onValueChange,
  id,
  size = "default",
  className,
  disabled,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: TimeInputProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const reading = timeOfDayReading(timestampFormat);
  const { hour12, dayPeriods } = reading;
  const [draft, setDraft] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const [open, setOpen] = useState(false);
  const selectedHourRef = useRef<HTMLButtonElement>(null);
  const parts = splitTimeOfDay(value);
  const isPm = parts !== null && parts.hour >= 12;

  /**
   * Text that is not a time keeps showing and empties the value, so the form's own validation
   * stops a submit instead of quietly using the previous time.
   */
  const commitDraft = (): "unchanged" | "changed" | "invalid" => {
    if (draft === null) return "unchanged";
    const parsed = parseTimeOfDay(draft, { ...reading, fallbackPm: isPm });
    if (parsed === null) {
      setRejected(draft.trim() !== "");
      if (value !== "") onValueChange("");
      return "invalid";
    }
    setDraft(null);
    setRejected(false);
    if (parsed === value) return "unchanged";
    onValueChange(parsed);
    return "changed";
  };

  const choose = (next: { hour?: number; minute?: number }) => {
    setDraft(null);
    setRejected(false);
    onValueChange(toTimeOfDay(next.hour ?? parts?.hour ?? 0, next.minute ?? parts?.minute ?? 0));
  };

  const displayHour = (hour: number) => (hour12 ? String(hour) : String(hour).padStart(2, "0"));
  const hourOptions = hour12
    ? HOURS_12.map((hour) => ({
        label: displayHour(hour),
        hour: (hour % 12) + (isPm ? 12 : 0),
      }))
    : HOURS_24.map((hour) => ({ label: displayHour(hour), hour }));

  return (
    <InputGroup className={className}>
      <InputGroupInput
        nativeInput
        id={id}
        size={size}
        inputMode="text"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={rejected || undefined}
        placeholder={hour12 ? `--:-- ${dayPeriods[0]}` : "--:--"}
        value={draft ?? formatTimeOfDay(value, timestampFormat)}
        onChange={(event) => {
          setDraft(event.target.value);
          setRejected(false);
        }}
        onBlur={() => commitDraft()}
        onKeyDown={(event) => {
          // Flushed so the form submit this Enter triggers reads the new time; unreadable text blocks it.
          if (event.key === "Enter" && flushSync(commitDraft) === "invalid") event.preventDefault();
          if (event.key === "Escape" && draft !== null) {
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
            setRejected(false);
          }
        }}
      />
      <InputGroupAddon align="inline-end">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            disabled={disabled}
            aria-label={gt`Choose time`}
            render={<Button type="button" size="icon-xs" variant="ghost-muted" />}
          >
            <ClockIcon aria-hidden />
          </PopoverTrigger>
          <PopoverPopup
            align="end"
            padding="none"
            aria-label={gt`Choose time`}
            initialFocus={selectedHourRef}
          >
            <div className="flex gap-1 p-1">
              <TimeColumn
                label={gt({ context: "time picker column" })`Hour`}
                options={hourOptions.map((option) => ({
                  key: option.label,
                  label: option.label,
                  selected: parts?.hour === option.hour,
                  onSelect: () => choose({ hour: option.hour }),
                }))}
                selectedRef={selectedHourRef}
              />
              <TimeColumn
                label={gt({ context: "time picker column" })`Minute`}
                options={MINUTES.map((minute) => ({
                  key: String(minute),
                  label: String(minute).padStart(2, "0"),
                  selected: parts?.minute === minute,
                  onSelect: () => choose({ minute }),
                }))}
              />
              {hour12 ? (
                <TimeColumn
                  label={gt({ context: "time picker column, AM or PM" })`Period`}
                  options={dayPeriods.map((label, index) => ({
                    key: String(index),
                    label,
                    selected: parts !== null && isPm === (index === 1),
                    onSelect: () =>
                      choose({ hour: ((parts?.hour ?? 0) % 12) + (index === 1 ? 12 : 0) }),
                  }))}
                />
              ) : null}
            </div>
          </PopoverPopup>
        </Popover>
      </InputGroupAddon>
    </InputGroup>
  );
}

function TimeColumn(props: {
  readonly label: string;
  readonly options: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly selected: boolean;
    readonly onSelect: () => void;
  }>;
  readonly selectedRef?: RefObject<HTMLButtonElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM list to the chosen value once, when the picker opens; following every pick would move the list under the pointer.
  useLayoutEffect(() => {
    const list = listRef.current;
    const selected = list?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!list || !selected) return;
    list.scrollTop = selected.offsetTop - (list.clientHeight - selected.offsetHeight) / 2;
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = props.options[index + step];
    if (!next) return;
    next.onSelect();
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button");
    const target = buttons?.[index + step];
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div
      ref={listRef}
      role="group"
      aria-label={props.label}
      className="relative flex max-h-56 w-12 flex-col gap-0.5 overflow-y-auto overscroll-contain [scrollbar-width:none]"
    >
      {props.options.map((option, index) => (
        <button
          key={option.key}
          ref={option.selected ? props.selectedRef : undefined}
          type="button"
          aria-pressed={option.selected}
          tabIndex={
            option.selected || (index === 0 && !props.options.some((o) => o.selected)) ? 0 : -1
          }
          className="flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-sm text-foreground tabular-nums outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          onClick={option.onSelect}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
