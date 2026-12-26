import type * as Component from "effect/ui/Component";
import type * as Renderer from "effect/ui/Renderer";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { NumberField as KitNumberField, type NumberFieldEvents } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import type { FieldWidth, InputSize } from "./Input.ts";

import { mergeClasses } from "./internal.ts";

// apps/web's number-field.tsx look over ui-kit's `NumberField`, which owns parsing, formatting,
// stepping (held buttons repeat) and the form value. In the kit `view`: `Group(h, numberField)`.

export const Root = KitNumberField;

export type NumberFieldParts = Component.Headless.Parts<typeof KitNumberField>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onUpdate: (value: number | null) => M | undefined;
      readonly onCommit?: ((value: number | null) => M | undefined) | undefined;
    },
  ) =>
  (event: NumberFieldEvents): M | undefined =>
    event._tag === "Updated" ? handlers.onUpdate(event.value) : handlers.onCommit?.(event.value);

const GROUP =
  "relative flex w-full min-w-0 items-stretch justify-between overflow-hidden rounded-lg border border-input bg-background text-foreground shadow-xs/5 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24 data-disabled:opacity-64 dark:bg-input/32";

const SIZES: Record<InputSize, string> = {
  compact: "h-7 rounded-md text-xs",
  sm: "h-8 text-base sm:h-7 sm:text-sm",
  default: "h-9 text-base sm:h-8 sm:text-sm",
  lg: "h-10 text-base sm:h-9 sm:text-sm",
};

const STEP =
  "relative flex shrink-0 cursor-pointer items-center justify-center px-[calc(--spacing(3)-1px)] text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-64";

/** Decrement, input and increment in one bordered group. `label` names the input. */
export const Group = <M>(
  h: Html.H<M>,
  numberField: Pick<NumberFieldParts, "group" | "input" | "decrement" | "increment">,
  options: {
    readonly label: string;
    readonly size?: InputSize | undefined;
    readonly width?: FieldWidth | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
    /**
     * A unit after the number, such as "days": the input then sizes to its text and sits
     * right-aligned before it, as apps/web's retention field does. Decorative; put the unit in
     * `label` too.
     */
    readonly suffix?: string | undefined;
    /** `false` leaves out the decrease and increase buttons, as apps/web's bare input groups. */
    readonly steppers?: boolean | undefined;
    /** Names the input, so the owner can focus it with `HtmlCommand.focus`. */
    readonly ref?: Renderer.Ref<HTMLInputElement> | undefined;
    /** The visible text's form field name: a form's submit then reads the text as typed. */
    readonly textName?: string | undefined;
    /** The steppers' names, as apps/web's "Decrease provider health check interval". */
    readonly decreaseLabel?: string | undefined;
    readonly increaseLabel?: string | undefined;
  },
) =>
  numberField
    .group(
      h.div
        .attr("data-slot", "number-field-group")
        .class(
          mergeClasses(
            GROUP,
            SIZES[options.size ?? "default"],
            options.width === undefined || options.width === "full" ? null : options.width,
          ),
        ),
    )
    .children(
      options.steppers === false
        ? null
        : numberField
            .decrement({
              element: h.button
                .attr(
                  "aria-label",
                  options.decreaseLabel ?? (options.resolve ?? mSource)(msg("Decrease")),
                )
                .class(STEP),
            })
            .children(Icons.minus(h, 16)),
      numberField.input(
        (options.ref === undefined ? h.input : h.input.ref(options.ref))
          .attr("data-slot", "number-field-input")
          .attr("name", options.textName)
          .attr("aria-label", options.label)
          .attr("size", options.suffix === undefined ? undefined : "5")
          .class(
            mergeClasses(
              "w-full min-w-0 grow bg-transparent px-1 text-center tabular-nums outline-none",
              options.suffix === undefined ? "" : "w-auto grow-0 text-right",
            ),
          ),
      ),
      options.suffix === undefined
        ? null
        : h.span
            .attr("aria-hidden", "true")
            .attr("data-slot", "number-field-suffix")
            .class("self-center pr-2 text-xs")
            .children(options.suffix),
      options.steppers === false
        ? null
        : numberField
            .increment({
              element: h.button
                .attr(
                  "aria-label",
                  options.increaseLabel ?? (options.resolve ?? mSource)(msg("Increase")),
                )
                .class(STEP),
            })
            .children(Icons.plus(h, 16)),
    );
