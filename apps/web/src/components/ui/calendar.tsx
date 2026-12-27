import { useGT, useLocale } from "gt-react";
import { DayPicker, type Labels } from "@daypicker/react";
import { ChevronLeftIcon, ChevronRightIcon, ChevronsUpDownIcon } from "lucide-react";
import type * as React from "react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";

const buttonClassNames =
  "relative flex size-(--cell-size) text-base sm:text-sm items-center justify-center rounded-lg text-foreground not-in-data-selected:hover:bg-accent disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-30 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0";

function resolvedLocale(locale: string | undefined) {
  return new Intl.DateTimeFormat(locale).resolvedOptions().locale;
}

function languageOf(locale: string) {
  return new Intl.Locale(locale).language;
}

const defaultComponents = {
  // The visible month follows the formatting locale, which can differ from the calendar's `lang`.
  CaptionLabel: (props: React.ComponentProps<"span">): React.ReactElement => (
    <span {...props} lang={resolvedLocale(useFormattingLocale())} />
  ),
  Chevron: ({
    className,
    orientation,
    ...props
  }: {
    className?: string;
    orientation?: "left" | "right" | "up" | "down";
  }): React.ReactElement => {
    if (orientation === "left") {
      return (
        <ChevronLeftIcon
          className={cn(className, "rtl:rotate-180")}
          {...props}
          aria-hidden="true"
        />
      );
    }

    if (orientation === "right") {
      return (
        <ChevronRightIcon
          className={cn(className, "rtl:rotate-180")}
          {...props}
          aria-hidden="true"
        />
      );
    }

    return <ChevronsUpDownIcon className={className} {...props} aria-hidden="true" />;
  },
};

// DayPicker otherwise formats and labels with date-fns enUS, whatever the app language.
function localizedFormatters(locale: string | undefined, timeZone: string | undefined) {
  // DayPicker's grid is always Gregorian, so the month names must be too (fa-IR defaults to Persian).
  const calendar = "gregory";
  const caption = new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    calendar,
    timeZone,
  });
  const monthDropdown = new Intl.DateTimeFormat(locale, { month: "short", calendar, timeZone });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone });
  const formatters = {
    formatCaption: (month: Date) => caption.format(month),
    formatMonthDropdown: (month: Date) => monthDropdown.format(month),
  };
  // Intl has no two-letter weekday, so English keeps DayPicker's own "Mo".
  if (weekday.resolvedOptions().locale.startsWith("en")) return formatters;
  return { ...formatters, formatWeekdayName: (day: Date) => weekday.format(day) };
}

/** Rounds the band of a range where a week or a month cuts it. */
function bandEdges(weekStart: number) {
  return {
    "band-start": (day: Date) => day.getDate() === 1 || day.getDay() === weekStart,
    "band-end": (day: Date) =>
      day.getDay() === (weekStart + 6) % 7 ||
      new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getDate() === 1,
  };
}

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  components: userComponents,
  formatters: userFormatters,
  labels: userLabels,
  mode = "single",
  modifiers,
  modifiersClassNames,
  timeZone,
  ...props
}: React.ComponentProps<typeof DayPicker>): React.ReactElement {
  const gt = useGT();
  const lang = useLocale();
  const locale = useFormattingLocale();
  const localized = localizedFormatters(locale, timeZone);
  // "System" formats with the host locale, which packaged desktop pins to en-US whatever the catalog.
  const hostLocale = resolvedLocale(locale);
  const labelLocale = languageOf(hostLocale) === languageOf(lang) ? hostLocale : lang;
  const weekday = new Intl.DateTimeFormat(labelLocale, { weekday: "long", timeZone });
  const fullDate = new Intl.DateTimeFormat(labelLocale, {
    dateStyle: "full",
    calendar: "gregory",
    timeZone,
  });
  const labels: Partial<Labels> = {
    labelGrid: localizedFormatters(labelLocale, timeZone).formatCaption,
    labelNav: () => gt`Calendar`,
    labelPrevious: () => gt`Previous month`,
    labelNext: () => gt`Next month`,
    labelWeekday: (day) => weekday.format(day),
    labelDayButton: (day, modifiers) =>
      [modifiers.today && gt`Today`, fullDate.format(day), modifiers.selected && gt`Selected`]
        .filter(Boolean)
        .join(", "),
    ...userLabels,
  };
  const defaultClassNames = {
    button_next: buttonClassNames,
    button_previous: buttonClassNames,
    caption_label: "text-base sm:text-sm font-medium flex items-center gap-2 h-full",
    // The padding is part of the height, so a week without days is as tall as the others.
    day: "h-[calc(var(--cell-size)+2px)] w-(--cell-size) text-sm py-px",
    day_button: cn(
      "forced-colors:in-data-selected:bg-[Highlight]! forced-colors:in-data-selected:text-[HighlightText]! forced-colors:in-data-selected:forced-color-adjust-none",
      buttonClassNames,
      "in-data-disabled:pointer-events-none in-[.range-middle]:in-data-selected:bg-transparent in-data-selected:bg-foreground in-[.range-middle]:in-data-selected:text-foreground in-data-disabled:text-disabled-foreground in-data-outside:text-tertiary-foreground in-data-selected:in-data-outside:text-background in-data-selected:text-background in-data-disabled:line-through outline-none in-[[data-selected]:not(.range-middle)]:transition-[border-radius,box-shadow] focus-visible:z-1 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring",
    ),
    dropdown: "absolute bg-popover inset-0 opacity-0",
    dropdown_root:
      "relative has-focus:border-ring has-focus:ring-ring/50 has-focus:ring-[3px] has-focus:ring-inset border border-input shadow-xs/5 rounded-lg px-[calc(--spacing(3)-1px)] h-9 sm:h-8 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:-me-1",
    dropdowns:
      "w-full flex items-center text-base sm:text-sm justify-center h-(--cell-size) gap-1.5 *:[span]:font-medium",
    hidden: "invisible",
    month: "w-full",
    month_caption:
      "relative mx-(--cell-size) px-1 mb-1 flex h-(--cell-size) items-center justify-center z-2",
    months: "relative flex flex-col sm:flex-row gap-2",
    nav: "absolute top-0 flex w-full justify-between z-1",
    outside: "text-muted-foreground data-selected:bg-accent/50 data-selected:text-muted-foreground",
    // The band runs behind the solid first and last day; clipping keeps the rows apart.
    range_end: "range-end rounded-e-lg bg-accent bg-clip-content",
    range_middle: "range-middle bg-accent bg-clip-content",
    range_start: "range-start rounded-s-lg bg-accent bg-clip-content",
    today: cn(
      "*:after:pointer-events-none *:after:absolute *:after:bottom-1 *:after:start-1/2 *:after:z-1 *:after:size-[3px] *:after:-translate-x-1/2 *:after:rounded-full *:after:bg-foreground [&[data-selected]:not(.range-middle)>*]:after:bg-background [&[data-disabled]>*]:after:bg-disabled-foreground",
      "forced-colors:*:after:bg-[CanvasText]! forced-colors:[&[data-selected]>*]:after:bg-[HighlightText]!",
    ),
    week_number: "size-(--cell-size) p-0 text-xs font-medium text-tertiary-foreground",
    weekday: "size-(--cell-size) p-0 text-xs font-medium text-tertiary-foreground",
  };
  const mergedClassNames: typeof defaultClassNames = Object.keys(defaultClassNames).reduce(
    (acc, key) => {
      // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- key comes from defaultClassNames, whose keys are react-day-picker's class-name enum values as strings
      const userClass = classNames?.[key as keyof typeof classNames];
      const baseClass = defaultClassNames[key as keyof typeof defaultClassNames];

      acc[key as keyof typeof defaultClassNames] = userClass ? cn(baseClass, userClass) : baseClass;

      return acc;
    },
    { ...defaultClassNames } as typeof defaultClassNames,
  );

  const mergedComponents = {
    ...defaultComponents,
    ...userComponents,
  };

  const dayPickerProps = {
    className: cn(
      "w-fit [--cell-size:--spacing(10)] sm:[--cell-size:--spacing(9)] [&_table]:border-separate [&_table]:border-spacing-0",
      className,
    ),
    classNames: mergedClassNames,
    components: mergedComponents,
    "data-slot": "calendar",
    formatters: { ...localized, ...userFormatters },
    labels,
    // DayPicker otherwise declares its own en-US, so screen readers pick an English voice.
    lang,
    mode,
    modifiers: { ...(mode === "range" ? bandEdges(props.weekStartsOn ?? 0) : {}), ...modifiers },
    modifiersClassNames: {
      "band-start": "rounded-s-lg",
      "band-end": "rounded-e-lg",
      ...modifiersClassNames,
    },
    showOutsideDays,
    timeZone,
    ...props,
  };

  return <DayPicker {...(dayPickerProps as React.ComponentProps<typeof DayPicker>)} />;
}
