import { useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { T, useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { useClientSettings } from "../hooks/useSettings";
import { formatHourOfDay, formatTimeOfDay } from "../timestampFormat";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const MINUTES = Array.from({ length: 12 }, (_, index) => index * 5);
const LAST_MINUTE = MINUTES[MINUTES.length - 1] ?? 0;

const pad2 = (value: number) => String(value).padStart(2, "0");

function wakeAt(date: Date, hour: number, minute: number) {
  const wake = new Date(date);
  wake.setHours(hour, minute, 0, 0);
  return wake.getTime();
}

export function SnoozeTimePicker({
  id,
  date,
  nowMs,
  value,
  onChange,
}: {
  id: string;
  date: Date;
  nowMs: number;
  value: string;
  onChange: (value: string) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [open, setOpen] = useState(false);
  const hourColumnRef = useRef<HTMLDivElement>(null);
  const minuteColumnRef = useRef<HTMLDivElement>(null);
  const hour = Number(value.slice(0, 2));
  const minute = Number(value.slice(3, 5));
  const isPast = (h: number, m: number) => wakeAt(date, h, m) <= nowMs;
  const enabledHours = HOURS.filter((h) => !isPast(h, LAST_MINUTE));
  const enabledMinutes = MINUTES.filter((m) => !isPast(hour, m));

  const pickHour = (next: number) => {
    const nextMinute = isPast(next, minute)
      ? (MINUTES.find((m) => !isPast(next, m)) ?? minute)
      : minute;
    onChange(`${pad2(next)}:${pad2(nextMinute)}`);
  };
  const pickMinute = (next: number) => onChange(`${pad2(hour)}:${pad2(next)}`);

  const onColumnKeyDown = (event: KeyboardEvent<HTMLDivElement>, column: "hour" | "minute") => {
    const options = column === "hour" ? enabledHours : enabledMinutes;
    const current = column === "hour" ? hour : minute;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = options.indexOf(current);
      const nextIndex = index === -1 ? 0 : index + (event.key === "ArrowDown" ? 1 : -1);
      const next = options[Math.min(options.length - 1, Math.max(0, nextIndex))];
      if (next === undefined) return;
      if (column === "hour") pickHour(next);
      else pickMinute(next);
      event.currentTarget
        .querySelector(`[data-value="${next}"]`)
        ?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "ArrowRight" && column === "hour") {
      event.preventDefault();
      minuteColumnRef.current?.focus({ preventScroll: true });
    } else if (event.key === "ArrowLeft" && column === "minute") {
      event.preventDefault();
      hourColumnRef.current?.focus({ preventScroll: true });
    } else if (event.key === "Enter") {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button id={id} variant="outline" className="w-full justify-between" />}
      >
        <span className="tabular-nums">{formatTimeOfDay(value, timestampFormat)}</span>
        <ClockIcon className="size-4 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        padding="none"
        className="w-(--anchor-width)"
        initialFocus={hourColumnRef}
        aria-label={gt`Choose snooze time`}
      >
        <div className="grid grid-cols-2 px-2 pt-2 text-center text-muted-foreground text-xs">
          <span id={`${id}-hour`}>
            <T context="hour of the day">Hour</T>
          </span>
          <span id={`${id}-minute`}>
            <T context="minute of the hour">Minute</T>
          </span>
        </div>
        <div className="grid grid-cols-[1fr_1px_1fr] p-1">
          <TimeColumn
            columnRef={hourColumnRef}
            labelledBy={`${id}-hour`}
            options={HOURS}
            formatOption={(h) => formatHourOfDay(h, timestampFormat)}
            selected={hour}
            isDisabled={(h) => isPast(h, LAST_MINUTE)}
            onKeyDown={(event) => onColumnKeyDown(event, "hour")}
            onPick={(next) => {
              pickHour(next);
              hourColumnRef.current?.focus({ preventScroll: true });
            }}
          />
          <div className="my-1 bg-border" />
          <TimeColumn
            columnRef={minuteColumnRef}
            labelledBy={`${id}-minute`}
            options={MINUTES}
            formatOption={pad2}
            selected={minute}
            isDisabled={(m) => isPast(hour, m)}
            onKeyDown={(event) => onColumnKeyDown(event, "minute")}
            onPick={(next) => {
              pickMinute(next);
              setOpen(false);
            }}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function TimeColumn({
  columnRef,
  labelledBy,
  options,
  formatOption,
  selected,
  isDisabled,
  onKeyDown,
  onPick,
}: {
  columnRef: RefObject<HTMLDivElement | null>;
  labelledBy: string;
  options: readonly number[];
  formatOption: (value: number) => string;
  selected: number;
  isDisabled: (value: number) => boolean;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPick: (value: number) => void;
}) {
  return (
    <div
      ref={(node) => {
        columnRef.current = node;
        if (!node || node.dataset.centered) return;
        // Opens with the current value centered, like a native time column; later picks keep the scroll.
        node.dataset.centered = "true";
        const option = node.querySelector<HTMLElement>('[aria-selected="true"]');
        if (option) {
          node.scrollTop = option.offsetTop - node.clientHeight / 2 + option.offsetHeight / 2;
        }
      }}
      role="listbox"
      aria-labelledby={labelledBy}
      aria-activedescendant={`${labelledBy}-${selected}`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="group relative h-58 overflow-y-auto px-1 py-25 outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {options.map((option) => (
        <button
          key={option}
          id={`${labelledBy}-${option}`}
          type="button"
          role="option"
          tabIndex={-1}
          data-value={option}
          aria-selected={option === selected}
          disabled={isDisabled(option)}
          onClick={() => onPick(option)}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center justify-center rounded-lg text-base tabular-nums text-foreground sm:text-sm",
            "not-aria-selected:hover:bg-accent disabled:pointer-events-none disabled:text-muted-foreground/72 disabled:line-through",
            "aria-selected:bg-primary aria-selected:text-primary-foreground group-focus-visible:aria-selected:ring-2 group-focus-visible:aria-selected:ring-inset group-focus-visible:aria-selected:ring-ring/50",
          )}
        >
          {formatOption(option)}
        </button>
      ))}
    </div>
  );
}
