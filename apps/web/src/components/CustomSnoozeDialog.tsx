import { useId, useRef, useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { finishCustomSnooze } from "./customSnoozeDialogStore";
import { useNowMinute } from "../hooks/useNowMinute";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import type { MessageResolver } from "../i18n/messages";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
  type CustomSnoozeInput,
} from "@t3tools/client-runtime/state/thread-settled";
import { Button } from "./ui/button";
import { AlarmClockIcon, CalendarIcon, Settings2Icon } from "lucide-react";
import { Calendar } from "./ui/calendar";
import { formatShortTimestamp, weekStartsOn } from "../timestampFormat";
import { useClientSettings } from "../hooks/useSettings";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { Popover, PopoverTrigger, PopoverPopup } from "./ui/popover";
import { Input } from "./ui/input";
import { SubmitKbd } from "./SubmitKbd";
import { Label } from "./ui/label";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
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

type DurationParts = { readonly days: number; readonly hours: number; readonly minutes: number };

const DURATION_FIELDS = [
  {
    key: "days",
    label: msg("Days"),
    decrementLabel: msg("Fewer days"),
    incrementLabel: msg("More days"),
  },
  {
    key: "hours",
    label: msg("Hours"),
    decrementLabel: msg("Fewer hours"),
    incrementLabel: msg("More hours"),
  },
  {
    key: "minutes",
    label: msg("Minutes"),
    decrementLabel: msg("Fewer minutes"),
    incrementLabel: msg("More minutes"),
  },
] as const;

function durationMinutes(parts: DurationParts): number {
  return parts.days * 24 * 60 + parts.hours * 60 + parts.minutes;
}

/** "Returns today at 6:12 PM", "… tomorrow at 9:00 AM", or "… on Mon, Sep 29 at 9:00 AM". */
function formatReturnTime(
  wake: Date,
  now: Date,
  resolve: MessageResolver,
  locale: string | undefined,
  timestampFormat: TimestampFormat,
): string {
  const time = formatShortTimestamp(wake.toISOString(), timestampFormat, locale);
  const dayOffset = Math.round(
    (new Date(wake).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  if (dayOffset === 0) return resolve(msg`Returns today at ${{ time }}`);
  if (dayOffset === 1) return resolve(msg`Returns tomorrow at ${{ time }}`);
  const day = wake.toLocaleDateString(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(wake.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return resolve(msg`Returns on ${{ day }} at ${{ time }}`);
}

/** The current time, refreshed each minute while mounted so a live label never goes stale. */
function useMinuteClock(): Date {
  const now = useNowMinute();
  return new Date(`${now}:00Z`);
}

export function CustomSnoozeDialog() {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const id = useId();
  const navigate = useNavigate();
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const nowMinute = useNowMinute();
  // Follows the clock so a dialog left open past midnight stops offering yesterday.
  const today = startOfLocalDay(Date.parse(`${nowMinute}Z`));
  const [mode, setMode] = useState<CustomSnoozeInput["mode"]>("duration");
  const [date, setDate] = useState(initial);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [time, setTime] = useState(localSnoozeTime(initial));
  const [duration, setDuration] = useState<DurationParts>({ days: 0, hours: 2, minutes: 0 });
  const [error, setError] = useState<string | null>(null);
  const now = useMinuteClock();
  const totalMinutes = durationMinutes(duration);
  const durationInputs = useRef<Partial<Record<keyof DurationParts, HTMLInputElement | null>>>({});
  // Base UI reports no number for text it can't parse, so remember what was typed since the last one.
  const unparsedAmounts = useRef(new Set<string>());
  const input: CustomSnoozeInput =
    mode === "date"
      ? { mode, date: localSnoozeDate(date), time }
      : { mode, amount: String(totalMinutes), unit: "minutes" };
  const wakeAt = mode === "duration" ? resolveCustomSnooze(input, now) : null;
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
            const unparsedKeys =
              mode === "duration"
                ? DURATION_FIELDS.flatMap((field) =>
                    unparsedAmounts.current.has(durationInputs.current[field.key]?.value ?? "")
                      ? [field.key]
                      : [],
                  )
                : [];
            const unparsed = unparsedKeys.length > 0;
            // Base UI redisplays the stored amount after blur, so drop it or a second submit reuses it.
            if (unparsed) {
              setDuration((current) => ({
                ...current,
                ...Object.fromEntries(unparsedKeys.map((key) => [key, 0])),
              }));
            }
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
                <Toggle value="duration">
                  <T>Snooze for</T>
                </Toggle>
                <Toggle value="date">
                  <T>Date and time</T>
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
                              size="standard"
                              id={`${id}-date`}
                              variant="secondary"
                              className="w-full justify-between"
                            />
                          }
                        >
                          {date.toLocaleDateString(locale, {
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
                        onChange={(event) => {
                          setTime(event.target.value);
                          setError(null);
                        }}
                      />
                    </Label>
                  </div>
                ) : (
                  <div className="flex flex-col gap-4">
                    <fieldset className="flex min-w-0 flex-col gap-1.5">
                      <legend className="mb-1.5 text-muted-foreground text-label">
                        <T>Duration</T>
                      </legend>
                      <div className="grid grid-cols-3 gap-2">
                        {DURATION_FIELDS.map((field) => (
                          <NumberField
                            size="sm"
                            key={`${field.key}:${locale ?? "system"}`}
                            id={`${id}-${field.key}`}
                            min={0}
                            step={1}
                            {...(locale === undefined ? {} : { locale })}
                            value={duration[field.key]}
                            onValueChange={(value) => {
                              unparsedAmounts.current.clear();
                              setDuration((current) => ({
                                ...current,
                                [field.key]: Math.max(0, Math.floor(value ?? 0)),
                              }));
                              setError(null);
                            }}
                          >
                            <NumberFieldGroup>
                              <NumberFieldDecrement aria-label={messages(field.decrementLabel)} />
                              <NumberFieldInput
                                ref={(node) => {
                                  durationInputs.current[field.key] = node;
                                }}
                                aria-label={messages(field.label)}
                                onChange={(event) =>
                                  unparsedAmounts.current.add(event.currentTarget.value)
                                }
                              />
                              <NumberFieldIncrement aria-label={messages(field.incrementLabel)} />
                            </NumberFieldGroup>
                            <label
                              htmlFor={`${id}-${field.key}`}
                              className="text-dim-foreground text-meta"
                            >
                              {messages(field.label)}
                            </label>
                          </NumberField>
                        ))}
                      </div>
                    </fieldset>
                    <p className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-body surface-selected-soft">
                      <AlarmClockIcon
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      {wakeAt
                        ? formatReturnTime(new Date(wakeAt), now, messages, locale, timestampFormat)
                        : gt`Set a duration longer than zero.`}
                    </p>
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
              size="standard"
              type="button"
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
            <Button
              size="standard"
              type="button"
              variant="secondary"
              onClick={() => finishCustomSnooze(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button size="standard" type="submit">
              <T context="verb">Snooze</T>
              <SubmitKbd />
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
