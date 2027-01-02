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
import { CalendarIcon, Settings2Icon } from "lucide-react";
import { Calendar } from "./ui/calendar";
import { weekStartsOn } from "../timestampFormat";
import { useNowMinute } from "../hooks/useNowMinute";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { Popover, PopoverTrigger, PopoverPopup } from "./ui/popover";
import { toAsciiDigits } from "@t3tools/client-runtime/ascii-digits";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "./ui/select";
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

function clockPart(value: string, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : fallback;
}

function formatClock(hour: number, minute: number) {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Native time inputs ignore Persian and Arabic-Indic digits, so apply those digits ourselves. */
function applyTimeDigit(
  time: string,
  segment: "hour" | "minute",
  digit: number,
  pending: boolean,
): { time: string; segment: "hour" | "minute"; pending: boolean } {
  const [hourText = "0", minuteText = "0"] = time.split(":");
  let hour = clockPart(hourText, 0);
  let minute = clockPart(minuteText, 0);
  if (segment === "hour") {
    if (!pending) {
      hour = digit;
      return {
        time: formatClock(hour, minute),
        segment: digit > 2 ? "minute" : "hour",
        pending: digit <= 2,
      };
    }
    const next = hour * 10 + digit;
    hour = next <= 23 ? next : digit;
    return { time: formatClock(hour, minute), segment: "minute", pending: false };
  }
  if (!pending) {
    minute = digit;
    return {
      time: formatClock(hour, minute),
      segment: "minute",
      pending: digit <= 5,
    };
  }
  const next = minute * 10 + digit;
  minute = next <= 59 ? next : digit;
  return { time: formatClock(hour, minute), segment: "minute", pending: false };
}

export function CustomSnoozeDialog() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const id = useId();
  const navigate = useNavigate();
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const nowMinute = useNowMinute();
  // Follows the clock so a dialog left open past midnight stops offering yesterday.
  const today = startOfLocalDay(Date.parse(`${nowMinute}Z`));
  const [mode, setMode] = useState<CustomSnoozeInput["mode"]>("date");
  const [date, setDate] = useState(initial);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [time, setTime] = useState(localSnoozeTime(initial));
  const [amount, setAmount] = useState("2");
  const [unit, setUnit] = useState<"minutes" | "hours" | "days">("hours");
  const [error, setError] = useState<string | null>(null);
  const amountInputRef = useRef<HTMLInputElement>(null);
  const timeSegment = useRef<"hour" | "minute">("hour");
  const timeDigitPending = useRef(false);
  const timeRef = useRef(time);
  // Base UI reports no number for text it can't parse, so remember what was typed since the last one.
  const unparsedAmounts = useRef(new Set<string>());
  const input: CustomSnoozeInput =
    mode === "date" ? { mode, date: localSnoozeDate(date), time } : { mode, amount, unit };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finishCustomSnooze(null);
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const unparsed = unparsedAmounts.current.has(amountInputRef.current?.value ?? "");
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
            <DialogTitle>
              <T>Custom snooze</T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose when snoozed threads return to your inbox.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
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
              <div className="flex flex-col gap-4">
                {mode === "date" ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label htmlFor={`${id}-date`}>
                        <T context="calendar date">Date</T>
                      </Label>
                      <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                        <PopoverTrigger
                          render={
                            <Button
                              id={`${id}-date`}
                              variant="outline"
                              className="w-full justify-between"
                            />
                          }
                        >
                          {date.toLocaleDateString(locale, {
                            calendar: "gregory",
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                          <CalendarIcon className="size-4 text-muted-foreground" />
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
                    <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-time`}>
                      <T context="time of day">Time</T>
                      <Input
                        nativeInput
                        id={`${id}-time`}
                        className="h-9 sm:h-8"
                        type="time"
                        required
                        value={time}
                        onClick={(event) => {
                          const box = event.currentTarget.getBoundingClientRect();
                          timeSegment.current =
                            event.clientX - box.left < box.width * 0.4 ? "hour" : "minute";
                          timeDigitPending.current = false;
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "ArrowLeft") {
                            timeSegment.current = "hour";
                            timeDigitPending.current = false;
                          } else if (event.key === "ArrowRight") {
                            timeSegment.current = "minute";
                            timeDigitPending.current = false;
                          } else if (/^\d$/.test(event.key)) {
                            const next = applyTimeDigit(
                              timeRef.current,
                              timeSegment.current,
                              Number(event.key),
                              timeDigitPending.current,
                            );
                            timeSegment.current = next.segment;
                            timeDigitPending.current = next.pending;
                          }
                        }}
                        onBeforeInput={(event) => {
                          const data = event.data;
                          if (data === null) return;
                          const ascii = toAsciiDigits(data);
                          if (ascii === data || !/^\d+$/.test(ascii)) return;
                          event.preventDefault();
                          let nextTime = timeRef.current;
                          let segment = timeSegment.current;
                          let pending = timeDigitPending.current;
                          for (const digit of ascii) {
                            const next = applyTimeDigit(nextTime, segment, Number(digit), pending);
                            nextTime = next.time;
                            segment = next.segment;
                            pending = next.pending;
                          }
                          timeSegment.current = segment;
                          timeDigitPending.current = pending;
                          timeRef.current = nextTime;
                          setTime(nextTime);
                          setError(null);
                        }}
                        onChange={(event) => {
                          timeRef.current = event.target.value;
                          setTime(event.target.value);
                          setError(null);
                        }}
                      />
                    </Label>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
                      <Label htmlFor={`${id}-amount`}>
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
                    <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-unit`}>
                      <T context="unit of time">Unit</T>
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
                    </Label>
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
              className="sm:mr-auto"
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
            <Button type="button" variant="outline" onClick={() => finishCustomSnooze(null)}>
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
