import { CalendarIcon } from "lucide-react";
import { useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { weekStartsOn } from "~/timestampFormat";
import { Button } from "./button";
import { Calendar } from "./calendar";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

interface DateFieldProps {
  id?: string;
  /** A local calendar day; its time of day is ignored. */
  value: Date | undefined;
  onValueChange: (value: Date) => void;
  /** Names the calendar popup for assistive technology. */
  popupLabel: string;
  /** The first day that can be picked. */
  min?: Date;
}

/** A button showing a date, which opens a calendar to change it. */
function DateField({ id, value, onValueChange, popupLabel, min }: DateFieldProps) {
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button id={id} variant="outline" className="w-full justify-between" />}
      >
        {value?.toLocaleDateString(locale, {
          calendar: "gregory",
          month: "short",
          day: "numeric",
          year: "numeric",
        })}
        <CalendarIcon className="size-4 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="start" aria-label={popupLabel}>
        <Calendar
          mode="single"
          required
          selected={value}
          {...(value === undefined ? {} : { defaultMonth: value })}
          {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
          {...(min === undefined ? {} : { disabled: { before: min } })}
          onSelect={(selected) => {
            onValueChange(selected);
            setOpen(false);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

export { DateField };
