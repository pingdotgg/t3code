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
            <DialogTitle>
              <T>Custom snooze</T>
            </DialogTitle>
            <DialogDescription>
              {wake ? (
                gt`Back in your inbox · ${{ time: formatDateTimeTimestamp(wake, timestampFormat) }}`
              ) : (
                <T>Choose when snoozed threads return to your inbox.</T>
              )}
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
                      <Label htmlFor={`${id}-time`}>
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
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label htmlFor={`${id}-unit`}>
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
