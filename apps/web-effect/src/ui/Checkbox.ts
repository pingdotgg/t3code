import type * as Html from "effect/ui/html/Html";
import { Checkbox as KitCheckbox } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// Mirrors apps/web/src/components/ui/checkbox.tsx.

const ROOT =
  "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-[.25rem] border border-foreground/55 bg-background not-dark:bg-clip-padding shadow-xs/5 outline-none transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[3px] not-data-disabled:not-data-checked:not-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:outline-destructive/48 data-disabled:opacity-64 sm:size-4 dark:not-data-checked:bg-input/32 dark:focus-visible:aria-invalid:outline-destructive/24 dark:not-data-disabled:not-data-checked:not-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)] [[data-disabled],[data-checked],[aria-invalid]]:shadow-none cursor-pointer data-disabled:cursor-not-allowed";

/** A checkbox on ui-kit's `Checkbox`. It keeps state, so give each one on a view its own `key`. */
export const Checkbox = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly checked: boolean;
    /** apps/web's partly-checked state: a dash instead of the tick. */
    readonly indeterminate?: boolean | undefined;
    readonly label?: string | undefined;
    readonly onCheckedChange: (checked: boolean) => M | undefined;
    readonly disabled?: boolean | undefined;
  },
) =>
  KitCheckbox(h, {
    key: options.key,
    props: {
      checked: options.checked,
      indeterminate: options.indeterminate,
      disabled: options.disabled,
    },
    onEmit: (event) => options.onCheckedChange(event.checked),
    view: (checkbox) =>
      checkbox
        .root(
          h.button
            .attr("data-slot", "checkbox")
            .attr("aria-label", options.label)
            .class(mergeClasses(ROOT)),
        )
        .children(
          checkbox
            .indicator(
              h.span.class(
                "-inset-px absolute flex items-center justify-center rounded-[.25rem] text-primary-foreground data-unchecked:hidden data-checked:bg-primary data-indeterminate:text-foreground in-[[data-slot=checkbox]:focus-visible]:inset-shadow-[0_0_0_3px_var(--t3-canvas)] in-[[data-slot=checkbox]:focus-visible]:outline-2 in-[[data-slot=checkbox]:focus-visible]:outline-solid in-[[data-slot=checkbox]:focus-visible]:-outline-offset-2 in-[[data-slot=checkbox]:focus-visible]:outline-inherit",
              ),
            )
            // apps/web's own 3px-stroke check, heavier than lucide's.
            .children(
              h
                .el("svg")
                .attrs({
                  viewBox: "0 0 24 24",
                  fill: "none",
                  stroke: "currentColor",
                  "stroke-width": "3",
                  "stroke-linecap": "round",
                  "stroke-linejoin": "round",
                })
                .attr("aria-hidden", "true")
                .attr("class", "size-3.5 sm:size-3")
                .children(
                  h.el("path").attrs({
                    d: checkbox.indeterminate
                      ? "M5.252 12h13.496"
                      : "M5.252 12.7 10.2 18.63 18.748 5.37",
                  }),
                ),
            ),
        ),
  });
