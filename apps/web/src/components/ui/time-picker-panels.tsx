import { useGT } from "gt-react";
import { useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

import { cn } from "~/lib/utils";

import {
  DIAL_RING,
  joinTime,
  padTime,
  splitTime,
  timeAtDialPoint,
  type TimePart,
} from "./timePicker.logic";

interface TimePanelProps {
  readonly value: string;
  readonly hour12: boolean;
  readonly onChange: (value: string) => void;
  /** The element that takes focus when the picker opens. */
  readonly initialFocusRef: RefObject<HTMLElement | null>;
}

const PERIODS = ["AM", "PM"] as const;
const focusRing =
  "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Where a twelfth of a turn lies on a ring, as offsets into the dial. */
function dialPoint(position: number, ring: number) {
  const angle = (position * Math.PI) / 6;
  return {
    left: `${50 + ring * 100 * Math.sin(angle)}%`,
    top: `${50 - ring * 100 * Math.cos(angle)}%`,
  };
}

function hourRing(hour: number, hour12: boolean) {
  return !hour12 && (hour === 0 || hour > 12) ? DIAL_RING.inner : DIAL_RING.outer;
}

function dialMarks(part: TimePart, hour12: boolean) {
  if (part === "minute") {
    return Array.from({ length: 12 }, (_, position) => ({
      value: position * 5,
      label: padTime(position * 5),
      position,
      ring: DIAL_RING.outer,
    }));
  }
  if (hour12) {
    return Array.from({ length: 12 }, (_, position) => ({
      value: position,
      label: String(position || 12),
      position,
      ring: DIAL_RING.outer,
    }));
  }
  return Array.from({ length: 24 }, (_, hour) => ({
    value: hour,
    label: padTime(hour),
    position: hour % 12,
    ring: hourRing(hour, hour12),
  }));
}

export function TimeDial({ value, hour12, onChange, initialFocusRef }: TimePanelProps) {
  const gt = useGT();
  const [part, setPart] = useState<TimePart>("hour");
  // The time under the pointer. It is reported on release, so a drag does not save each step.
  const [dragged, setDragged] = useState<string | null>(null);
  const time = dragged ?? value;
  const { hour, minute } = splitTime(time);
  const afternoon = hour >= 12;
  const position = part === "hour" ? hour % 12 : minute / 5;
  const ring = part === "hour" ? hourRing(hour, hour12) : DIAL_RING.outer;
  const marks = dialMarks(part, hour12);
  const knobValue = part === "minute" ? minute : hour12 ? hour % 12 : hour;
  const markAtKnob = marks.find((mark) => mark.value === knobValue);
  const partLabels = { hour: gt`Hour`, minute: gt`Minute` };
  const partText = { hour: padTime(hour12 ? hour % 12 || 12 : hour), minute: padTime(minute) };

  function pointerTime(event: PointerEvent<HTMLDivElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    return timeAtDialPoint({
      time,
      part,
      hour12,
      x: (event.clientX - left) / width - 0.5,
      y: (event.clientY - top) / height - 0.5,
    });
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    onChange(part === "hour" ? joinTime(hour + step, minute) : joinTime(hour, minute + step));
  }

  return (
    <div className="w-60" onKeyDown={handleKeyDown}>
      <div className="flex items-center justify-center gap-1.5 text-3xl font-medium tabular-nums">
        {(["hour", "minute"] as const).map((item, index) => (
          <span key={item} className="contents">
            {index > 0 ? <span aria-hidden>:</span> : null}
            <button
              type="button"
              aria-label={`${partLabels[item]} ${partText[item]}`}
              aria-pressed={part === item}
              className={cn(
                "h-12 w-16 cursor-pointer rounded-lg",
                focusRing,
                part === item ? "bg-primary/15 text-primary" : "bg-muted hover:bg-accent",
              )}
              onClick={() => setPart(item)}
            >
              {partText[item]}
            </button>
          </span>
        ))}
        {hour12 ? (
          <div className="ms-1 flex h-12 flex-col overflow-hidden rounded-lg border border-border text-xs">
            {PERIODS.map((period, index) => {
              const selected = afternoon === (index === 1);
              return (
                <button
                  type="button"
                  key={period}
                  aria-pressed={selected}
                  className={cn(
                    "w-10 flex-1 cursor-pointer",
                    focusRing,
                    selected
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-accent",
                  )}
                  onClick={() => onChange(joinTime((hour % 12) + index * 12, minute))}
                >
                  {period}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      <div
        ref={initialFocusRef as RefObject<HTMLDivElement | null>}
        role="slider"
        tabIndex={0}
        aria-label={partLabels[part]}
        aria-valuemin={0}
        aria-valuemax={part === "hour" ? 23 : 59}
        aria-valuenow={part === "hour" ? hour : minute}
        aria-valuetext={
          part === "hour" && hour12
            ? `${hour % 12 || 12} ${PERIODS[afternoon ? 1 : 0]}`
            : partText[part]
        }
        className={cn(
          "relative mx-auto mt-3 size-56 cursor-pointer touch-none select-none rounded-full bg-muted",
          focusRing,
        )}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragged(pointerTime(event));
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            setDragged(pointerTime(event));
        }}
        onPointerUp={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          onChange(pointerTime(event));
          setPart("minute");
        }}
        onLostPointerCapture={() => setDragged(null)}
      >
        <span
          className="pointer-events-none absolute top-1/2 left-1/2 h-0.5 origin-left -translate-y-1/2 bg-primary"
          style={{ width: `${ring * 100}%`, rotate: `${position * 30 - 90}deg` }}
        />
        <span className="pointer-events-none absolute top-1/2 left-1/2 size-1.5 -translate-1/2 rounded-full bg-primary" />
        {marks.map((mark) => (
          <span
            key={mark.value}
            className={cn(
              "pointer-events-none absolute -translate-1/2 tabular-nums",
              mark.ring === DIAL_RING.inner ? "text-xs text-muted-foreground" : "text-sm",
            )}
            style={dialPoint(mark.position, mark.ring)}
          >
            {mark.label}
          </span>
        ))}
        <span
          className={cn(
            "pointer-events-none absolute flex size-8 -translate-1/2 items-center justify-center rounded-full bg-primary text-primary-foreground tabular-nums",
            ring === DIAL_RING.inner ? "text-xs" : "text-sm",
          )}
          style={dialPoint(position, ring)}
        >
          {markAtKnob?.label ?? <span className="size-1 rounded-full bg-primary-foreground" />}
        </span>
      </div>
    </div>
  );
}

function centerSelected(list: HTMLDivElement | null) {
  const selected = list?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (list && selected) {
    list.scrollTop = selected.offsetTop - (list.clientHeight - selected.offsetHeight) / 2;
  }
}

function TimeList({
  label,
  selected,
  options,
  onSelect,
  selectedRef,
}: {
  readonly label: string;
  readonly selected: number;
  readonly options: ReadonlyArray<{ value: number; label: string; muted?: boolean }>;
  readonly onSelect: (value: number) => void;
  readonly selectedRef?: RefObject<HTMLElement | null>;
}) {
  return (
    <div
      ref={centerSelected}
      role="listbox"
      aria-label={label}
      className="relative max-h-52 overflow-y-auto overscroll-contain px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      onKeyDown={(event) => {
        const { key, currentTarget: list } = event;
        const option = (event.target as Element).closest('[role="option"]');
        let next: Element | null | undefined;
        if (key === "ArrowUp") next = option?.previousElementSibling;
        else if (key === "ArrowDown") next = option?.nextElementSibling;
        else if (key === "ArrowLeft" || key === "ArrowRight") {
          const sibling =
            key === "ArrowLeft" ? list.previousElementSibling : list.nextElementSibling;
          next = sibling?.querySelector('[aria-selected="true"]');
        } else return;
        event.preventDefault();
        if (!(next instanceof HTMLButtonElement)) return;
        next.focus();
        // Moving to another list only changes what the next key acts on.
        if (next.parentElement === list) next.click();
      }}
    >
      {options.map((option) => {
        const isSelected = option.value === selected;
        return (
          <button
            type="button"
            role="option"
            key={option.value}
            ref={isSelected ? (selectedRef as RefObject<HTMLButtonElement | null>) : undefined}
            tabIndex={isSelected ? 0 : -1}
            aria-selected={isSelected}
            className={cn(
              "block h-7 w-12 cursor-pointer rounded-md text-center text-sm tabular-nums",
              focusRing,
              isSelected ? "bg-primary font-medium text-primary-foreground" : "hover:bg-accent",
              !isSelected && option.muted && "text-muted-foreground/60",
            )}
            onClick={() => onSelect(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const MINUTES = Array.from({ length: 60 }, (_, minute) => ({
  value: minute,
  label: padTime(minute),
  muted: minute % 5 !== 0,
}));
const HOURS_24 = Array.from({ length: 24 }, (_, hour) => ({ value: hour, label: padTime(hour) }));
const HOURS_12 = Array.from({ length: 12 }, (_, hour) => ({
  value: hour,
  label: padTime(hour || 12),
}));

export function TimeLists({ value, hour12, onChange, initialFocusRef }: TimePanelProps) {
  const gt = useGT();
  const { hour, minute } = splitTime(value);
  const periodStart = hour < 12 ? 0 : 12;
  return (
    <div className="-mx-1 flex divide-x divide-border">
      <TimeList
        label={gt`Hour`}
        selected={hour12 ? hour % 12 : hour}
        options={hour12 ? HOURS_12 : HOURS_24}
        selectedRef={initialFocusRef}
        onSelect={(next) => onChange(joinTime(hour12 ? next + periodStart : next, minute))}
      />
      <TimeList
        label={gt`Minute`}
        selected={minute}
        options={MINUTES}
        onSelect={(next) => onChange(joinTime(hour, next))}
      />
      {hour12 ? (
        <TimeList
          label={gt`AM or PM`}
          selected={periodStart}
          options={PERIODS.map((label, index) => ({ value: index * 12, label }))}
          onSelect={(next) => onChange(joinTime((hour % 12) + next, minute))}
        />
      ) : null}
    </div>
  );
}
