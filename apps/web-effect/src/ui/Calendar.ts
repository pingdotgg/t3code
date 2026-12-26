import * as DateTime from "effect/DateTime";
import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import { Calendar as KitCalendar } from "effect/ui/kit";
import { ChevronLeft, ChevronRight } from "lucide";

import { mergeClasses } from "./internal.ts";
import { LucideIcon } from "./Lucide.ts";

// apps/web's calendar.tsx look (react-day-picker's single-month grid) over ui-kit's `Calendar`,
// which owns the grid dates, keyboard navigation and focus. The kit marks state on the day
// button itself, so apps/web's `in-data-*` (ancestor cell) classes read `data-*` here.

export const Root = KitCalendar;

export type CalendarParts = Component.Headless.Parts<typeof KitCalendar>;

const BUTTON =
  "relative flex size-(--cell-size) text-base sm:text-sm items-center justify-center rounded-lg text-foreground not-data-selected:hover:bg-accent disabled:pointer-events-none disabled:opacity-64 [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0";

const DAY =
  "forced-colors:data-selected:bg-[Highlight]! forced-colors:data-selected:text-[HighlightText]! forced-colors:data-selected:forced-color-adjust-none data-disabled:pointer-events-none data-selected:bg-primary data-selected:text-primary-foreground data-disabled:text-muted-foreground/72 data-outside-month:text-muted-foreground/72 data-disabled:line-through outline-none data-selected:transition-[border-radius,box-shadow] focus-visible:z-1 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50 data-today:after:pointer-events-none data-today:after:absolute data-today:after:bottom-1 data-today:after:start-1/2 data-today:after:z-1 data-today:after:size-[3px] data-today:after:-translate-x-1/2 data-today:after:rounded-full data-today:after:bg-primary data-today:data-selected:after:bg-background data-today:data-disabled:after:bg-foreground/30 forced-colors:data-today:after:bg-[CanvasText]! forced-colors:data-today:data-selected:after:bg-[HighlightText]!";

const ICON = "pointer-events-none shrink-0 rtl:rotate-180";

const WEEKDAY = "size-(--cell-size) p-0 text-xs font-medium text-muted-foreground/72";

/**
 * The month grid with its caption and previous/next buttons. English weekdays keep
 * react-day-picker's two letters ("Mo"), as apps/web does.
 */
export const Body = <M>(
  h: Html.H<M>,
  calendar: CalendarParts,
  options: {
    readonly locale: string;
    readonly previousLabel: string;
    readonly nextLabel: string;
  },
) => {
  const english = options.locale.startsWith("en");
  return calendar
    .root(
      h.div
        .attr("data-slot", "calendar")
        .class("relative w-fit p-3 [--cell-size:--spacing(10)] sm:[--cell-size:--spacing(9)]"),
    )
    .children(
      h.div.class("relative flex flex-col gap-2 sm:flex-row").children(
        h.nav
          .class("absolute top-0 z-1 flex w-full justify-between")
          .children(
            calendar
              .previous(h.button.class(BUTTON))
              .attr("aria-label", options.previousLabel)
              .children(LucideIcon(h, ChevronLeft).attr("class", ICON)),
            calendar
              .next(h.button.class(BUTTON))
              .attr("aria-label", options.nextLabel)
              .children(LucideIcon(h, ChevronRight).attr("class", ICON)),
          ),
        calendar.months.map((month) =>
          h.div
            .key(DateTime.formatIsoDateUtc(month.month))
            .class("w-full")
            .children(
              h.div
                .class(
                  "relative z-2 mx-(--cell-size) mb-1 flex h-(--cell-size) items-center justify-center px-1",
                )
                .children(
                  month
                    .heading(
                      h.span.class(
                        "flex h-full items-center gap-2 text-base font-medium sm:text-sm",
                      ),
                    )
                    .children(month.title),
                ),
              month.grid(h.table.class("w-full border-collapse")).children(
                h.thead.children(
                  h.tr
                    .class("flex")
                    .children(
                      calendar.weekdays.map((day, index) =>
                        calendar
                          .weekday({ element: h.th.class(WEEKDAY), index })
                          .children(english ? day.short.slice(0, 2) : day.short),
                      ),
                    ),
                ),
                h.tbody.children(
                  month.weeks.map((week) =>
                    h.tr
                      .key(DateTime.formatIsoDateUtc(week[0] ?? month.month))
                      .class("mt-0 flex w-full")
                      .children(
                        week.map((date) =>
                          month
                            .cell({ element: h.td.class("size-(--cell-size) py-px text-sm"), date })
                            .children(
                              month
                                .day({ element: h.button.class(mergeClasses(BUTTON, DAY)), date })
                                .children(String(DateTime.getPartUtc(date, "day"))),
                            ),
                        ),
                      ),
                  ),
                ),
              ),
            ),
        ),
      ),
    );
};
