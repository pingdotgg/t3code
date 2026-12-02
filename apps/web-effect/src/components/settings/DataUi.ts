import { Component, Mount } from "@effect/ui";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ChevronRight } from "lucide";

import { LucideIcon, NumberField, Switch } from "../../ui/index.ts";
import { msg, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

/** apps/web's `RetentionControl`: turning a rule on opens an unsaved 8-day draft. */
export const RETENTION_DRAFT_DAYS = 8;

/** Focuses a rule's age field as it appears for a rule just switched on (React's autoFocus). */
const FocusRetentionInput = Mount.make(
  "FocusRetentionInput",
  { args: { focus: Schema.Boolean } },
  (node: HTMLElement, { focus }) =>
    Effect.sync(() => {
      if (focus) node.querySelector("input")?.focus();
    }).pipe(Effect.as(Component.noop)),
);

/** A day count that can be off, like apps/web's `RetentionControl`. */
export const DataRetentionControl = <M>(
  h: Html.H<M>,
  options: {
    readonly m: Messages;
    readonly key: string;
    readonly label: string;
    readonly value: number | null;
    /** The age being edited or a rule just switched on, not saved yet. */
    readonly draft: number | undefined;
    readonly minimum?: number;
    readonly onToggle: (enabled: boolean) => M;
    readonly onUpdate: (value: number | null) => M;
    readonly onCommit: (value: number | null) => M;
    /** Focus left the row. An age the user never touched stays unsaved, so the draft drops. */
    readonly onLeave: () => M;
  },
) => {
  const on = options.value !== null || options.draft !== undefined;
  return h.div
    .class("flex items-center gap-3")
    .on("focusout", ({ within }) =>
      within || options.draft === undefined ? undefined : options.onLeave(),
    )
    .children(
      on
        ? h.div.onMount(FocusRetentionInput({ focus: options.value === null })).children(
            NumberField.Root(h, {
              key: `retention-${options.key}`,
              props: {
                value: options.draft ?? options.value,
                min: options.minimum ?? 1,
                max: 3650,
                step: 1,
              },
              onEmit: NumberField.events(h, {
                onUpdate: options.onUpdate,
                onCommit: options.onCommit,
              }),
              view: (numberField) =>
                numberField.root(h.div.class("flex items-center gap-2")).children(
                  NumberField.Group(h, numberField, {
                    label: options.m(msg`${{ label: options.label }} in days`),
                    size: "sm",
                    resolve: options.m,
                  }).class("w-28"),
                  h.span
                    .class("text-xs")
                    .attr("aria-hidden", "true")
                    .children(
                      options.m(
                        msg`${plural(
                          { count: options.draft ?? options.value ?? 0 },
                          { one: "day", other: "days" },
                        )}`,
                      ),
                    ),
                ),
            }),
          )
        : h.span.class("text-xs text-muted-foreground").children(options.m(msg("Off"))),
      Switch(h, {
        checked: on,
        label: options.label,
        onToggle: options.onToggle(!on),
      }),
    );
};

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
  h.section
    .attr("id", options.id)
    .attr("tabindex", "-1")
    .class("outline-none")
    .children(
      h.div
        .class(
          "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5",
        )
        .children(
          h.div.class("flex flex-wrap items-center gap-x-4 px-3 sm:px-4").children(
            h.button
              .attr("type", "button")
              .attr("aria-expanded", options.open ? "true" : "false")
              .class(
                "flex min-h-11 min-w-0 flex-1 basis-40 cursor-pointer items-center gap-2 rounded-md py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )
              .on("click", options.onToggle)
              .children(
                LucideIcon(h, ChevronRight, { size: 16 }).attr(
                  "class",
                  options.open
                    ? "size-4 shrink-0 rotate-90 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none"
                    : "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                ),
                h.span.class("shrink-0 text-sm font-medium").children(options.title),
                options.summary
                  ? h.span
                      .class("min-w-0 truncate text-xs text-muted-foreground")
                      .children(options.summary)
                  : null,
              ),
          ),
          options.open
            ? h.div
                .class(
                  "border-t border-border/50 *:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
                )
                .children(options.children)
            : null,
        ),
    );
