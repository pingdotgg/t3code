import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { RadioGroup as KitRadioGroup } from "effect/ui/kit";

import { textDirection } from "@t3tools/shared/textDirection";

import { mergeClasses } from "./internal.ts";

// apps/web's radio-group.tsx look over ui-kit's `RadioGroup`, which owns roving focus, arrow keys
// and the hidden form input.

export const Root = KitRadioGroup;

export type RadioGroupParts = Component.Headless.Parts<typeof KitRadioGroup>;

/** The circle with its dot; `label` names it (a wrapping `<label>` alone doesn't on TestHost). */
export const Item = <M>(
  h: Html.H<M>,
  radioGroup: Pick<RadioGroupParts, "radio" | "indicator">,
  options: { readonly value: string; readonly label?: string | undefined },
) =>
  radioGroup
    .radio({
      element: h.button
        .attr("data-slot", "radio")
        .attr("aria-label", options.label)
        .class(
          mergeClasses(
            "relative inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full border border-foreground/55 bg-background shadow-xs/5 outline-none transition-shadow focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-checked:border-primary data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-64 dark:bg-input/32 forced-colors:data-checked:forced-color-adjust-none forced-colors:data-checked:border-[Highlight] forced-colors:data-checked:bg-[Highlight]",
          ),
        ),
      value: options.value,
    })
    .children(
      radioGroup.indicator({
        element: h.span.class(
          "size-1.5 rounded-full bg-primary-foreground forced-colors:forced-color-adjust-none forced-colors:bg-[HighlightText]",
        ),
        value: options.value,
      }) ?? null,
    );

/** A vertical list of labelled radios, one value at a time. */
export const List = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly label: string;
    readonly value: V | null;
    readonly options: ReadonlyArray<{
      readonly value: V;
      readonly label: string;
      readonly description?: string | undefined;
      /** Leads the label, such as a project's icon. */
      readonly icon?: View.Input<M> | undefined;
      /** Ends the row, such as a badge saying how the option stands. */
      readonly badge?: View.Input<M> | undefined;
      readonly disabled?: boolean | undefined;
    }>;
    readonly onChange: (value: V) => M | undefined;
    readonly disabled?: boolean | undefined;
  },
) =>
  KitRadioGroup(h, {
    key: options.key,
    props: {
      value: options.value,
      items: options.options.map((option) => ({
        value: option.value,
        disabled: option.disabled,
      })),
      disabled: options.disabled,
    },
    onEmit: ({ value }) => {
      const picked = options.options.find((option) => option.value === value);
      return picked === undefined ? undefined : options.onChange(picked.value);
    },
    view: (radioGroup) =>
      radioGroup
        .root(h.div.attr("data-slot", "radio-group").class(mergeClasses("flex flex-col gap-2")))
        .attr("aria-label", options.label)
        .children(
          options.options.map((option) =>
            h.label
              .key(option.value)
              .class("flex cursor-pointer items-start gap-2 text-sm text-foreground")
              .children(
                h.span
                  .class("flex h-5 items-center")
                  .children(Item(h, radioGroup, { value: option.value, label: option.label })),
                h.span
                  .class("flex min-w-0 flex-1 flex-col gap-0.5")
                  .children(
                    option.icon === undefined
                      ? h.span.attr("dir", textDirection(option.label)).children(option.label)
                      : h.span
                          .class("flex items-center gap-1.5")
                          .children(
                            option.icon,
                            h.span.attr("dir", textDirection(option.label)).children(option.label),
                          ),
                    option.description === undefined
                      ? null
                      : h.span.class("text-xs text-muted-foreground").children(option.description),
                  ),
                option.badge === undefined
                  ? null
                  : h.span.class("flex h-5 shrink-0 items-center").children(option.badge),
              ),
          ),
        ),
  });
