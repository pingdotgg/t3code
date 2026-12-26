import type * as View from "effect/ui/View";
import * as Html from "effect/ui/html/Html";

import { ChevronRight } from "lucide";

import { Collapsible, LucideIcon, NumberField, Switch } from "../../ui/index.ts";
import { focusedActiveElement } from "../../lib/ownerWindow.ts";
import { msg, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

/** apps/web's `RetentionControl`: turning a rule on opens an unsaved 8-day draft. */
export const RETENTION_DRAFT_DAYS = 8;

/** A rule's age field, which the page focuses as the rule switches on (React's autoFocus). */
export const RetentionInput = Html.ref("RetentionInput", "input");

/** A day count that can be off, like apps/web's `RetentionControl`. */
export const DataRetentionControl = <M>(
  h: Html.H<M>,
  options: {
    readonly m: Messages;
    readonly key: string;
    readonly label: string;
    readonly value: number | null;
    /**
     * The age being edited or a rule just switched on, not saved yet; `null` while a saved age's
     * text reads as no number.
     */
    readonly draft: number | null | undefined;
    /** Bumped by `onEscape`: the field drops text it holds that reads as no number. */
    readonly resets: number;
    readonly minimum?: number;
    readonly onToggle: (enabled: boolean) => M;
    readonly onUpdate: (value: number | null) => M;
    readonly onCommit: (value: number | null) => M;
    /** Focus left a saved rule's row, or Escape in one being switched on: the draft drops. */
    readonly onLeave: () => M;
    /** Escape in a saved rule's edited age: the draft drops and the age field is focused again. */
    readonly onEscape: () => M;
  },
) => {
  const on = options.value !== null || options.draft !== undefined;
  // apps/web: saving an age can start a cleanup sweep, so a rule being switched on holds its
  // age, untouched, stepped or typed, until Enter or focus leaves the row.
  const enabling = options.value === null && options.draft !== undefined;
  // A held age stays while its text reads as no number.
  const update = (value: number | null) =>
    value === null && options.value === null ? undefined : options.onUpdate(value);
  const leave = () =>
    options.draft === undefined
      ? undefined
      : !enabling
        ? options.onLeave()
        : // Another window taking focus leaves the field active, and is not a choice of the shown age.
          options.draft === RETENTION_DRAFT_DAYS && retentionRowHasFocus(options.key)
          ? undefined
          : options.onCommit(options.draft);
  return h.div
    .class("flex items-center gap-3")
    .attr("data-retention-row", options.key)
    .on("focusout", ({ within }) => (within ? undefined : leave()))
    .on(
      "keydown",
      (press) =>
        // A key an input method takes is its own; the dialog leaves a composing Escape alone too.
        press.composing
          ? undefined
          : // An unhandled Escape would close the settings page; a held or edited age reverts instead.
            press.key === "Escape" && options.draft !== undefined
            ? options.value === null
              ? options.onLeave()
              : options.onEscape()
            : press.key === "Enter" && enabling && options.draft !== undefined
              ? options.onCommit(options.draft)
              : undefined,
      { preventDefault: true },
    )
    .children(
      on
        ? h.div.children(
            NumberField.Root(h, {
              key: `retention-${options.key}-${options.resets}`,
              props: {
                value: options.draft ?? options.value,
                min: options.minimum ?? 1,
                max: 3650,
                step: 1,
              },
              onEmit: NumberField.events(h, {
                onUpdate: update,
                // While switching on, a stepper or blur commit only moves the held age.
                onCommit: enabling ? update : options.onCommit,
              }),
              view: (numberField) =>
                numberField.root(h.div.class("flex items-center gap-2")).children(
                  NumberField.Group(h, numberField, {
                    label: options.m(msg`${{ label: options.label }} in days`),
                    size: "sm",
                    resolve: options.m,
                    ref: RetentionInput.at(options.key),
                    decreaseLabel: options.m(msg`Decrease ${{ label: options.label }}`),
                    increaseLabel: options.m(msg`Increase ${{ label: options.label }}`),
                    // apps/web draws the unit inside the stepper, between the input and +.
                    suffix: options.m(
                      msg`${plural(
                        { count: options.draft ?? options.value ?? 0 },
                        { one: "day", other: "days" },
                      )}`,
                    ),
                  }),
                ),
            }),
          )
        : h.span.class("text-xs text-muted-foreground").children(options.m(msg("Off"))),
      Switch(h, {
        checked: on,
        label: options.label,
        // Keeps focus in the age field, so switching off never commits an edited age first.
        keepFocus: true,
        onToggle: options.onToggle(!on),
      }),
    );
};

const retentionRowHasFocus = (key: string) =>
  typeof document !== "undefined" &&
  focusedActiveElement()?.closest(`[data-retention-row="${key}"]`) != null;

/** A committed day count within apps/web's retention bounds. */
export const clampRetentionDays = (days: number, minimum = 1) =>
  Math.min(3650, Math.max(minimum, Math.round(days)));

/** apps/web's FoldedSettingsSection: a card whose header opens the rows under it. */
export const FoldedCard = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly open: boolean;
    readonly onToggle: M;
    readonly children: C;
  },
) =>
  Collapsible.Root(h, {
    key: options.id,
    props: { open: options.open },
    onEmit: Collapsible.events(h, { onToggle: () => options.onToggle }),
    view: (fold) =>
      fold
        .root(h.section.attr("id", options.id).attr("tabindex", "-1").class("outline-none"))
        .children(
          h.div
            .class(
              "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5",
            )
            .children(
              // Controls drop below the title once it and 2.5rem of summary no longer fit beside them.
              h.div
                .class("flex flex-wrap items-center gap-x-4 px-3 sm:px-4")
                .children(
                  fold
                    .trigger(
                      h.button.class(
                        "group flex min-h-11 min-w-0 flex-1 basis-auto cursor-pointer items-center gap-2 rounded-md py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      ),
                    )
                    .children(
                      LucideIcon(h, ChevronRight, { size: 16 }).attr(
                        "class",
                        "size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none",
                      ),
                      h.span.class("shrink-0 text-sm font-medium").children(options.title),
                      options.summary
                        ? h.span
                            .class(
                              "min-w-10 grow truncate text-xs text-muted-foreground contain-inline-size",
                            )
                            .children(options.summary)
                        : null,
                    ),
                ),
              fold
                .panel(
                  h.div.class(
                    "border-t border-border/50 *:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
                  ),
                )
                ?.children(options.children) ?? null,
            ),
        ),
  });
