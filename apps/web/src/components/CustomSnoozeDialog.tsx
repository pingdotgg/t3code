import { useId, useRef, useState } from "react";
import { T, useGT } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { finishCustomSnooze } from "./customSnoozeDialogStore";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
  type CustomSnoozeInput,
} from "@t3tools/client-runtime/state/thread-settled";
import { Button } from "./ui/button";
import { Settings2Icon } from "lucide-react";
import { Calendar } from "./ui/calendar";
import { useClientSettings } from "../hooks/useSettings";
import { formatDateTimeTimestamp, weekStartsOn } from "../timestampFormat";
import { useNowMinute } from "../hooks/useNowMinute";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { Popover, PopoverTrigger, PopoverPopup } from "./ui/popover";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

import { Toggle, ToggleGroup } from "./ui/toggle-group";
import {
  Select,
  SelectButton,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "./ui/select";
import {
  NumberField,
  NumberFieldGroup,
  NumberFieldInput,
  NumberFieldDecrement,
  NumberFieldIncrement,
} from "./ui/number-field";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";

function startOfLocalDay(ms: number) {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day;
}

function WakeClock({ wake }: { wake: string | null }) {
  const date = wake ? new Date(wake) : null;
  const minutes = date?.getMinutes() ?? 0;
  return (
    <svg
      aria-hidden
      className="size-10 shrink-0"
      viewBox="0 0 40 40"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
    >
      <circle cx="20" cy="20" r="19" strokeOpacity=".15" />
      {Array.from({ length: 12 }, (_, i) => (
        <path
          key={i}
          d={i % 3 === 0 ? "M20 4v3" : "M20 4v1"}
          strokeOpacity={i % 3 === 0 ? ".7" : ".35"}
          transform={`rotate(${i * 30} 20 20)`}
        />
      ))}
      {date && (
        <>
          <path
            d="M20 20V12"
            strokeWidth="2.5"
            transform={`rotate(${date.getHours() * 30 + minutes / 2} 20 20)`}
          />
          <path d="M20 20V8" strokeWidth="1.5" transform={`rotate(${minutes * 6} 20 20)`} />
        </>
      )}
      <circle cx="20" cy="20" r="1.5" fill="currentColor" />
    </svg>
  );
}

const shortcuts = [
  [15, "minutes"],
  [30, "minutes"],
  [1, "hours"],
  [2, "hours"],
  [4, "hours"],
  [8, "hours"],
  [1, "days"],
] as const;

function SnoozeStrip({
  input,
  today,
  onDate,
  onDuration,
}: {
  input: CustomSnoozeInput;
  today: Date;
  onDate: (day: Date) => void;
  onDuration: (
    amount: string,
    unit: Extract<CustomSnoozeInput, { mode: "duration" }>["unit"],
  ) => void;
}) {
  const name = useId();
  const locale = useFormattingLocale();
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const fullDate = new Intl.DateTimeFormat(locale, { dateStyle: "full", calendar: "gregory" });
  const number = new Intl.NumberFormat(locale);
  const choices =
    input.mode === "date"
      ? Array.from({ length: 7 }, (_, index) => {
          const day = new Date(today);
          day.setDate(day.getDate() + index);
          return {
            label: fullDate.format(day),
            selected: localSnoozeDate(day) === input.date,
            select: () => onDate(day),
            content: (
              <>
                <span className="max-w-full truncate text-xs font-normal opacity-70">
                  {weekday.format(day)}
                </span>
                {number.format(day.getDate())}
              </>
            ),
          };
        })
      : shortcuts.map(([amount, unit]) => {
          const format = (unitDisplay: "narrow" | "long") =>
            amount.toLocaleString(locale, {
              style: "unit",
              unit: unit.slice(0, -1),
              unitDisplay,
            });
          return {
            label: format("long"),
            selected: input.unit === unit && Number(input.amount) === amount,
            select: () => onDuration(String(amount), unit),
            content: <span className="max-w-full truncate">{format("narrow")}</span>,
          };
        });
  return (
    <div className="grid grid-cols-7 gap-1">
      {choices.map(({ label, selected, select, content }) => (
        <label
          key={label}
          className="relative flex h-13.5 min-w-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg text-sm font-medium tabular-nums transition-colors hover:bg-foreground/5 has-focus-visible:outline-2 has-focus-visible:outline-ring has-checked:bg-foreground has-checked:text-background motion-reduce:transition-none"
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            aria-label={label}
            checked={selected}
            onChange={select}
          />
          {content}
        </label>
      ))}
    </div>
  );
}

export function CustomSnoozeDialog() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const id = useId();
  const navigate = useNavigate();
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const nowMinute = useNowMinute();
  // Follows the clock so a dialog left open past midnight stops offering yesterday.
  const nowMs = Date.parse(`${nowMinute}Z`);
  const today = startOfLocalDay(nowMs);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [mode, setMode] = useState<CustomSnoozeInput["mode"]>("date");
  const [date, setDate] = useState(initial);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [time, setTime] = useState(localSnoozeTime(initial));
  const [amount, setAmount] = useState("2");
  const [unit, setUnit] = useState<"minutes" | "hours" | "days">("hours");
  const [error, setError] = useState<string | null>(null);
  const amountInputRef = useRef<HTMLInputElement>(null);
  // Base UI reports no number for text it can't parse, so remember what was typed since the last one.
  const unparsedAmounts = useRef(new Set<string>());
  const input: CustomSnoozeInput =
    mode === "date" ? { mode, date: localSnoozeDate(date), time } : { mode, amount, unit };
  const wake = resolveCustomSnooze(input, new Date(nowMs));
  const wakeLabel = wake ? formatDateTimeTimestamp(wake, timestampFormat) : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finishCustomSnooze(null);
      }}
    >
      <DialogPopup size="md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const unparsed =
              mode === "duration" &&
              unparsedAmounts.current.has(amountInputRef.current?.value ?? "");
            // Base UI redisplays the stored amount after blur, so drop it or a second submit reuses it.
            if (unparsed) setAmount("");
            const snoozedUntil = unparsed ? null : resolveCustomSnooze(input, new Date());
            if (!snoozedUntil) {
              setError(
                mode === "date"
                  ? gt`Choose a valid date and time in the future.`
                  : gt`Enter a positive duration.`,
              );
              return;
            }
            finishCustomSnooze({ snoozedUntil });
          }}
        >
          <DialogHeader>
            <div className="flex items-center gap-3">
              <WakeClock wake={wake} />
              <div className="min-w-0 space-y-0.5">
                <DialogTitle>
                  <T>Custom snooze</T>
                </DialogTitle>
                <DialogDescription>
                  {wakeLabel ? (
                    <time dateTime={wake ?? undefined} aria-live="polite">
                      <span className="hidden sm:inline">{gt`Back in your inbox · ${{ time: wakeLabel }}`}</span>
                      <span className="sm:hidden">{wakeLabel}</span>
                    </time>
                  ) : (
                    <T>Choose when snoozed threads return to your inbox.</T>
                  )}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <ToggleGroup
                aria-label={gt`Schedule type`}
                className="w-full *:flex-1"
                value={[mode]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "date" || value === "duration") setMode(value);
                  setError(null);
                }}
              >
                <Toggle value="date">
                  <T>Date and time</T>
                </Toggle>
                <Toggle value="duration">
                  <T>Duration</T>
                </Toggle>
              </ToggleGroup>
              <SnoozeStrip
                input={input}
                today={today}
                onDate={(day) => {
                  setDate(day);
                  setError(null);
                }}
                onDuration={(next, nextUnit) => {
                  setUnit(nextUnit);
                  unparsedAmounts.current.clear();
                  setAmount(next);
                  setError(null);
                }}
              />
              <div>
                {mode === "date" ? (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label className="sr-only" htmlFor={`${id}-date`}>
                        <T context="calendar date">Date</T>
                      </Label>
                      <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                        <PopoverTrigger render={<SelectButton id={`${id}-date`} />}>
                          {date.toLocaleDateString(locale, {
                            calendar: "gregory",
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                        </PopoverTrigger>
                        <PopoverPopup align="start" aria-label={gt`Choose snooze date`}>
                          <Calendar
                            mode="single"
                            required
                            selected={date}
                            defaultMonth={date}
                            {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
                            disabled={{ before: today }}
                            onSelect={(selected) => {
                              setDate(selected);
                              setCalendarOpen(false);
                              setError(null);
                            }}
                          />
                        </PopoverPopup>
                      </Popover>
                    </div>
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label className="sr-only" htmlFor={`${id}-time`}>
                        <T context="time of day">Time</T>
                      </Label>
                      <Input
                        nativeInput
                        id={`${id}-time`}
                        type="time"

                        required
                        value={time}
                        onChange={(event) => {
                          setTime(event.target.value);
                          setError(null);
                        }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    <NumberField
                      key={locale ?? "system"}
                      id={`${id}-amount`}
                      min={0}
                      step="any"
                      {...(locale === undefined ? {} : { locale })}
                      value={amount === "" ? null : Number(amount)}
                      onValueChange={(value) => {
                        unparsedAmounts.current.clear();
                        setAmount(value === null ? "" : String(value));
                        setError(null);
                      }}
                    >
                      <Label className="sr-only" htmlFor={`${id}-amount`}>
                        <T>Snooze for</T>
                      </Label>
                      <NumberFieldGroup>
                        <NumberFieldDecrement aria-label={gt`Decrease duration`} />
                        <NumberFieldInput
                          ref={amountInputRef}

                          required
                          onChange={(event) =>
                            unparsedAmounts.current.add(event.currentTarget.value)
                          }
                        />
                        <NumberFieldIncrement aria-label={gt`Increase duration`} />
                      </NumberFieldGroup>
                    </NumberField>
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label className="sr-only" htmlFor={`${id}-unit`}>
                        <T context="unit of time">Unit</T>
                      </Label>
                      <Select
                        value={unit}
                        items={{ minutes: gt`Minutes`, hours: gt`Hours`, days: gt`Days` }}
                        onValueChange={(value) => {
                          if (value === "minutes" || value === "hours" || value === "days")
                            setUnit(value);
                          setError(null);
                        }}
                      >
                        <SelectTrigger id={`${id}-unit`} className="min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="minutes">
                            <T>Minutes</T>
                          </SelectItem>
                          <SelectItem value="hours">
                            <T>Hours</T>
                          </SelectItem>
                          <SelectItem value="days">
                            <T>Days</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                )}
              </div>
            </div>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              size="multiline"
              variant="ghost-muted"
              className="sm:-ms-2.5 sm:me-auto"
              onClick={() => {
                finishCustomSnooze(null);
                void navigate({
                  to: "/settings/threads",
                  hash: "snooze-options",
                });
              }}
            >
              <Settings2Icon />
              <T>Edit snooze options</T>
            </Button>
            <Button type="button" variant="ghost" onClick={() => finishCustomSnooze(null)}>
              <T>Cancel</T>
            </Button>
            <Button type="submit">
              <T context="verb">Snooze</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
