import type { UsageSummaryInput } from "@t3tools/contracts";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import {
  usageCalendarDay,
  usageDateRange,
  type UsagePeriodSelection,
} from "@t3tools/shared/usagePayments";
import { useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WINDOW_OPTIONS } from "./usageShortcuts";

export function UsagePeriodControls(props: {
  readonly period: UsagePeriodSelection;
  readonly window: UsageSummaryInput;
  readonly windowLabel: string;
  readonly firstDay?: string | undefined;
  readonly report: boolean;
  readonly shortcutTitle: (option: (typeof WINDOW_OPTIONS)[number]) => string;
  readonly selectPreset: (period: Exclude<UsagePeriodSelection, "custom">) => void;
  readonly selectRange: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const custom =
    props.period === "custom" ||
    (typeof props.period === "number" &&
      !WINDOW_OPTIONS.some((option) => option.days === props.period));
  const selected = open || custom ? [] : [String(props.period)];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-y py-2">
      <div className="flex flex-wrap items-center gap-1">
        <ToggleGroup
          aria-label={gt("Usage period")}
          className="flex-wrap"
          value={selected}
          onValueChange={([value]) => {
            if (value === "year") props.selectPreset(value);
            else if (value) props.selectPreset(Number(value));
          }}
        >
          {WINDOW_OPTIONS.map((option) => (
            <Toggle
              key={option.days}
              value={String(option.days)}
              title={props.shortcutTitle(option)}
            >
              {m(option.label)}
            </Toggle>
          ))}
          {(props.report || props.period === "year") && (
            <Toggle value="year">{gt("Last year")}</Toggle>
          )}
        </ToggleGroup>
        <Button
          size="sm"
          variant={open || custom ? "secondary" : "ghost"}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          {gt("Custom")}
        </Button>
      </div>
      <span className="text-xs text-muted-foreground">{props.windowLabel}</span>
      {open && (
        <UsageDateRangeDialog
          window={props.window}
          firstDay={props.report ? props.firstDay : undefined}
          close={() => setOpen(false)}
          apply={(window) => {
            props.selectRange(window);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function UsageDateRangeDialog(props: {
  readonly window: UsageSummaryInput;
  readonly firstDay?: string | undefined;
  readonly close: () => void;
  readonly apply: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [selection, setSelection] = useState(() => ({
    from: new Date(props.window.sinceDay + "T12:00:00"),
    to: new Date(props.window.untilDay + "T12:00:00") as Date | undefined,
  }));
  const [today] = useState(() => new Date());
  const todayKey = usageCalendarDay(today);
  const from = usageCalendarDay(selection.from);
  const until = selection.to && usageCalendarDay(selection.to);
  const range = usageDateRange(from, until, today);
  const history = props.firstDay && usageDateRange(props.firstDay, todayKey, today);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.close();
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{gt("Select a date range")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <Calendar
            mode="range"
            captionLayout="dropdown"
            defaultMonth={selection.to ?? selection.from}
            endMonth={today}
            selected={selection}
            disabled={{ after: today }}
            onDayClick={(day, modifiers) => {
              if (modifiers.disabled) return;
              setSelection((previous) => {
                if (previous.to) return { from: day, to: undefined };
                return day < previous.from
                  ? { from: day, to: previous.from }
                  : { from: previous.from, to: day };
              });
            }}
          />
          <p className="mt-2 text-xs text-muted-foreground" aria-live="polite">
            {until === undefined
              ? gt("From {start}. Select an end date.", { start: formatDayShort(from, locale) })
              : gt("From {start} · Until {end}", {
                  start: formatDayShort(from, locale),
                  end: formatDayShort(until, locale),
                })}
          </p>
        </DialogPanel>
        <DialogFooter>
          {history && (
            <Button variant="ghost" onClick={() => props.apply(history)}>
              {gt("All history")}
            </Button>
          )}
          <Button variant="outline" onClick={props.close}>
            {gt("Cancel")}
          </Button>
          <Button
            disabled={!range}
            onClick={() => {
              if (range) props.apply(range);
            }}
          >
            {gt("Apply")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
