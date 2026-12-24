import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
  type CustomSnoozeInput,
} from "@t3tools/client-runtime/state/thread-settled";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { Calendar as CalendarIcon, Settings2 } from "lucide";
import { msg } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { weekStartsOn } from "../lib/time.ts";
import * as Calendar from "../ui/Calendar.ts";
import {
  Button,
  Dialog,
  Input,
  Label,
  LucideIcon,
  NumberField,
  Popover,
  Select,
  ToggleGroup,
} from "../ui/index.ts";
import { AppClock, appClockMs } from "../lib/appClock.ts";

// Port of apps/web/src/components/CustomSnoozeDialog.tsx: a snooze until a date and time, or for
// a duration. The thread title menu and the sidebar both open it for their "Custom…" entry.

export const CustomSnoozeDialogEvents = UiSchema.TaggedEnum({
  Snoozed: { snoozedUntil: Schema.String },
  Cancelled: {},
  /** "Edit snooze options": the dialog closes and Settings → Threads opens at the presets. */
  RequestedSnoozeOptions: {},
});
export type CustomSnoozeDialogEvents = typeof CustomSnoozeDialogEvents.Type;

const Unit = Schema.Literals(["minutes", "hours", "days"]);
const Mode = Schema.Literals(["date", "duration"]);

export const CustomSnoozeDialogMessage = UiSchema.TaggedEnum({
  PickedMode: { mode: Mode },
  RequestedCalendar: { open: Schema.Boolean },
  PickedDate: { date: Schema.DateTimeUtc },
  RequestedMonth: { month: Schema.DateTimeUtc },
  UpdatedTime: { value: Schema.String },
  UpdatedAmount: { value: Schema.NullOr(Schema.Number) },
  RequestedUnitSelect: { open: Schema.Boolean },
  PickedUnit: { value: Schema.String },
  /** `typed` is the amount's text as shown, which may not read as a number. */
  Submitted: { typed: Schema.optional(Schema.NullOr(Schema.String)) },
  ResolvedSnooze: { snoozedUntil: Schema.NullOr(Schema.String) },
  RequestedClose: {},
  PressedSnoozeOptions: {},
});

const AMOUNT_TEXT = "custom-snooze-amount-text";

/** What typed digits read as in the locale, with its grouping and decimal marks; null if not a number. */
const readsAs = (text: string, locale: string) => {
  const parts = new Intl.NumberFormat(locale || undefined).formatToParts(11111.1);
  const group = parts.find((part) => part.type === "group")?.value ?? ",";
  const decimal = parts.find((part) => part.type === "decimal")?.value ?? ".";
  const normalized = text.trim().split(group).join("").replace(/\s/g, "").split(decimal).join(".");
  const value = normalized === "" ? Number.NaN : Number(normalized);
  return Number.isFinite(value) ? value : null;
};

const CustomSnoozeDialogModel = Schema.Struct({
  mode: Mode,
  /** Local calendar day, `YYYY-MM-DD`. */
  date: Schema.String,
  /** The calendar's shown month, as its first day. */
  month: Schema.String,
  calendarOpen: Schema.Boolean,
  /** Local time of day, `HH:MM`. */
  time: Schema.String,
  amount: Schema.String,
  unit: Unit,
  unitSelectOpen: Schema.Boolean,
  error: Schema.NullOr(Mode),
});
type CustomSnoozeDialogModel = typeof CustomSnoozeDialogModel.Type;

export const ResolveCustomSnooze = Command.make(
  "t3/CustomSnoozeDialog/Resolve",
  {
    args: {
      mode: Mode,
      date: Schema.String,
      time: Schema.String,
      amount: Schema.String,
      unit: Unit,
    },
  },
  (input) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) =>
      CustomSnoozeDialogMessage.ResolvedSnooze({
        snoozedUntil: resolveCustomSnooze(inputOf(input), new Date(nowMs)),
      }),
    ),
);

const inputOf = (
  model: Pick<CustomSnoozeDialogModel, "mode" | "date" | "time" | "amount" | "unit">,
): CustomSnoozeInput =>
  model.mode === "date"
    ? { mode: "date", date: model.date, time: model.time }
    : { mode: "duration", amount: model.amount, unit: model.unit };

/** A local `YYYY-MM-DD` as the kit calendar's day value. */
const calendarDay = (date: string) => DateTime.makeUnsafe(`${date}T00:00:00Z`);

/** apps/web: an hour from when the dialog opens. */
export const initialCustomSnooze = (nowMs: number): CustomSnoozeDialogModel => {
  const initial = new Date(nowMs + 3_600_000);
  const date = localSnoozeDate(initial);
  return {
    mode: "date",
    date,
    month: `${date.slice(0, 8)}01`,
    calendarOpen: false,
    time: localSnoozeTime(initial),
    amount: "2",
    unit: "hours",
    unitSelectOpen: false,
    error: null,
  };
};

const UNITS = [
  { value: "minutes", label: msg("Minutes") },
  { value: "hours", label: msg("Hours") },
  { value: "days", label: msg("Days") },
] as const;

const isUnit = Schema.is(Unit);

/** Mount it while the snooze is asked for; it always draws open. */
export const CustomSnoozeDialog = Html.component({
  name: "CustomSnoozeDialog",
  /** `openedAt`: when it was asked for, on its opener's clock; it starts an hour later. */
  props: Schema.Struct({ openedAt: Schema.Number }),
  model: CustomSnoozeDialogModel,
  message: CustomSnoozeDialogMessage,
  events: CustomSnoozeDialogEvents,
  reads: { now: AppClock, i18n: I18n },
}).make({
  init: ({ props }) => initialCustomSnooze(props.openedAt),
  update: {
    PickedMode: ($, { mode }) => $.evolve({ mode, error: null }),
    RequestedCalendar: ($, { open }) => $.evolve({ calendarOpen: open }),
    PickedDate: ($, { date }) =>
      $.evolve({ date: DateTime.formatIsoDateUtc(date), calendarOpen: false, error: null }),
    RequestedMonth: ($, { month }) => $.evolve({ month: DateTime.formatIsoDateUtc(month) }),
    UpdatedTime: ($, { value }) => $.evolve({ time: value, error: null }),
    UpdatedAmount: ($, { value }) =>
      $.evolve({ amount: value === null ? "" : String(value), error: null }),
    RequestedUnitSelect: ($, { open }) => $.evolve({ unitSelectOpen: open }),
    PickedUnit: ($, { value }) =>
      isUnit(value) ? $.evolve({ unit: value, unitSelectOpen: false, error: null }) : $,
    Submitted: ($, { typed }) =>
      // apps/web: text the field could not read leaves the stored amount behind, so it is not
      // snoozed for; dropping the amount keeps a second submit from using it either.
      $.model.mode === "duration" &&
      typed != null &&
      typed.trim() !== "" &&
      readsAs(typed, $.reads.i18n.locale) !==
        ($.model.amount === "" ? null : Number($.model.amount))
        ? $.evolve({ amount: "", error: "duration" })
        : $.run(
            ResolveCustomSnooze.make({
              mode: $.model.mode,
              date: $.model.date,
              time: $.model.time,
              amount: $.model.amount,
              unit: $.model.unit,
            }),
          ),
    ResolvedSnooze: ($, { snoozedUntil }) =>
      snoozedUntil === null
        ? $.evolve({ error: $.model.mode })
        : $.emit(CustomSnoozeDialogEvents.Snoozed({ snoozedUntil })),
    RequestedClose: ($) => $.emit(CustomSnoozeDialogEvents.Cancelled()),
    PressedSnoozeOptions: ($) => $.emit(CustomSnoozeDialogEvents.RequestedSnoozeOptions()),
  },
  view: (h, model) => {
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const today = DateTime.makeUnsafe(
      `${localSnoozeDate(new Date(appClockMs(h.reads.now)))}T00:00:00Z`,
    );
    const dateLabel = new Date(`${model.date}T00:00:00`).toLocaleDateString(locale, {
      calendar: "gregory",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const modeToggle = ToggleGroup.Root(h, {
      key: "custom-snooze-mode",
      props: { value: [model.mode], items: [{ value: "date" }, { value: "duration" }] },
      onEmit: ({ value }) => {
        const next = value[value.length - 1];
        return next === "date" || next === "duration"
          ? CustomSnoozeDialogMessage.PickedMode({ mode: next })
          : undefined;
      },
      view: (toggleGroup) =>
        ToggleGroup.List(h, toggleGroup, { variant: "segmented" })
          .attr("aria-label", m(msg("Schedule type")))
          .class("w-full *:flex-1")
          .children(
            ToggleGroup.Item(h, toggleGroup, {
              value: "date",
              variant: "segmented",
              size: "segmented",
            }).children(m(msg("Date and time"))),
            ToggleGroup.Item(h, toggleGroup, {
              value: "duration",
              variant: "segmented",
              size: "segmented",
            }).children(m(msg("Duration"))),
          ),
    });
    const dateFields = h.div.class("grid grid-cols-1 gap-3 sm:grid-cols-2").children(
      h.div.class("flex min-w-0 flex-col gap-2").children(
        Label(h)
          .attr("for", "custom-snooze-date")
          .children(m(msg({ context: "calendar date" })`Date`)),
        Popover.Root(h, {
          key: "custom-snooze-calendar",
          props: { open: model.calendarOpen, side: "bottom", align: "start" },
          onEmit: Popover.events(h, {
            onOpen: () => CustomSnoozeDialogMessage.RequestedCalendar({ open: true }),
            onClose: () => CustomSnoozeDialogMessage.RequestedCalendar({ open: false }),
          }),
          view: (popover) =>
            h.div.class("contents").children(
              Button(h, {
                variant: "outline",
                align: "between",
                element: popover.trigger({ element: h.button }),
              })
                .attr("id", "custom-snooze-date")
                .class("w-full")
                .children(
                  dateLabel,
                  LucideIcon(h, CalendarIcon, { size: 16 }).attr(
                    "class",
                    "pointer-events-none size-4 shrink-0 text-muted-foreground",
                  ),
                ),
              Popover.Content(h, popover, {
                padding: "none",
                children: [
                  Calendar.Root(h, {
                    key: "custom-snooze-calendar-grid",
                    props: {
                      value: calendarDay(model.date),
                      month: calendarDay(model.month),
                      today,
                      min: today,
                      locale,
                      ...(weekStartsOn === undefined ? {} : { firstDayOfWeek: weekStartsOn }),
                    },
                    onEmit: {
                      Picked: ({ date }) => CustomSnoozeDialogMessage.PickedDate({ date }),
                      RequestedMonth: ({ month }) =>
                        CustomSnoozeDialogMessage.RequestedMonth({ month }),
                    },
                    view: (calendar) =>
                      Calendar.Body(h, calendar, {
                        locale,
                        previousLabel: m(msg("Previous month")),
                        nextLabel: m(msg("Next month")),
                      }).attr("aria-label", m(msg("Choose snooze date"))),
                  }),
                ],
              }),
            ),
        }),
      ),
      Label(h)
        .attr("for", "custom-snooze-time")
        .class("flex min-w-0 flex-col items-stretch")
        .children(
          m(msg({ context: "time of day" })`Time`),
          Input(h, {
            value: model.time,
            onUpdate: (value) => CustomSnoozeDialogMessage.UpdatedTime({ value }),
          })
            .attr("id", "custom-snooze-time")
            .attr("type", "time")
            .attr("required", ""),
        ),
    );
    const durationFields = h.div.class("grid grid-cols-1 gap-3 sm:grid-cols-2").children(
      NumberField.Root(h, {
        // The field reads its locale once, so a language switch draws a new one.
        key: `custom-snooze-amount:${locale}`,
        props: {
          locale,
          value: model.amount === "" ? null : Number(model.amount),
          min: 0,
          step: "any",
          required: true,
        },
        onEmit: NumberField.events(h, {
          onUpdate: (value) => CustomSnoozeDialogMessage.UpdatedAmount({ value }),
        }),
        view: (numberField) =>
          numberField.root(h.div.class("flex min-w-0 flex-col gap-2")).children(
            Label(h)
              .attr("for", "custom-snooze-amount")
              .children(m(msg("Snooze for"))),
            NumberField.Group(h, numberField, {
              label: m(msg("Snooze for")),
              resolve: m,
              textName: AMOUNT_TEXT,
            }),
          ),
      }),
      Label(h)
        .attr("for", "custom-snooze-unit")
        .class("flex min-w-0 flex-col items-stretch")
        .children(
          m(msg({ context: "unit of time" })`Unit`),
          Select.Root(h, {
            key: "custom-snooze-unit",
            props: {
              open: model.unitSelectOpen,
              items: UNITS.map((unit) => ({ value: unit.value, label: m(unit.label) })),
              value: model.unit,
              id: "custom-snooze-unit",
            },
            onEmit: Select.events(h, {
              onOpen: () => CustomSnoozeDialogMessage.RequestedUnitSelect({ open: true }),
              onClose: () => CustomSnoozeDialogMessage.RequestedUnitSelect({ open: false }),
              onPick: (value) => CustomSnoozeDialogMessage.PickedUnit({ value }),
            }),
            view: (select) =>
              h.div.class("contents").children(
                Select.Trigger(h, select, { width: "w-full" }).class("min-w-0"),
                Select.Content(h, select, {
                  children: UNITS.map((unit) =>
                    Select.Item(h, select, { value: unit.value, label: m(unit.label) }).key(
                      unit.value,
                    ),
                  ),
                }),
              ),
          }),
        ),
    );
    return Dialog.Root(h, {
      key: "custom-snooze",
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => CustomSnoozeDialogMessage.RequestedClose() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          size: "md",
          resolve: m,
          children: [
            h.form
              .class("flex min-h-0 flex-col")
              .on(
                "submit",
                ({ fields }) =>
                  CustomSnoozeDialogMessage.Submitted({ typed: fields[AMOUNT_TEXT] ?? null }),
                { preventDefault: true },
              )
              .children(
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog).children(m(msg("Custom snooze"))),
                  Dialog.Description(h, dialog).children(
                    m(msg("Choose when snoozed threads return to your inbox.")),
                  ),
                ),
                Dialog.Panel(h).children(
                  h.div
                    .class("flex flex-col gap-4")
                    .children(
                      modeToggle,
                      h.div
                        .class("flex flex-col gap-4")
                        .children(model.mode === "date" ? dateFields : durationFields),
                    ),
                  model.error === null
                    ? null
                    : h.p
                        .attr("role", "alert")
                        .class("text-destructive")
                        .children(
                          model.error === "date"
                            ? m(msg("Choose a valid date and time in the future."))
                            : m(msg("Enter a positive duration.")),
                        ),
                ),
                Dialog.Footer(h).children(
                  Button(h, {
                    variant: "ghost-muted",
                    size: "multiline",
                    onPress: CustomSnoozeDialogMessage.PressedSnoozeOptions(),
                  })
                    .class("sm:mr-auto")
                    .children(LucideIcon(h, Settings2), m(msg("Edit snooze options"))),
                  Button(h, {
                    variant: "outline",
                    onPress: CustomSnoozeDialogMessage.RequestedClose(),
                  }).children(m(msg("Cancel"))),
                  Button(h, { type: "submit" }).children(m(msg({ context: "verb" })`Snooze`)),
                ),
              ),
          ],
        }),
    });
  },
});
