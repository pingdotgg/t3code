import type * as Html from "effect/ui/html/Html";

import { FIELD_CORE, type FieldWidth, type InputSize } from "./Input.ts";

import { mergeClasses } from "./internal.ts";

export interface NativeSelectOption<V extends string = string> {
  readonly value: V;
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly dir?: "ltr" | "rtl" | undefined;
}

// apps/web's select trigger sizes. `appearance-none` keeps the browser from drawing the value
// in its own control font, and the chevron is a background image so no wrapper is needed.
const SIZES: Record<InputSize, string> = {
  compact: "h-7 rounded-md ps-[calc(--spacing(2)-1px)] pe-6 text-xs",
  sm: "h-8 ps-[calc(--spacing(2.5)-1px)] pe-7 text-base sm:h-7 sm:text-sm",
  default: "h-9 ps-[calc(--spacing(3)-1px)] pe-7 text-base sm:h-8 sm:text-sm",
  lg: "h-10 ps-[calc(--spacing(3)-1px)] pe-8 text-base sm:h-9 sm:text-sm",
};

const CHEVRON =
  "appearance-none native-select-chevron bg-[length:12px] bg-[position:right_0.5rem_center] rtl:bg-[position:left_0.5rem_center] bg-no-repeat";

/**
 * A native `<select>` drawn like the inputs, for forms where a full `Select` popup is more than
 * the control needs. Chain width classes on the result.
 */
export const NativeSelect = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<NativeSelectOption<V>>;
    readonly onChange: (value: V) => M | undefined;
    readonly size?: InputSize | undefined;
    readonly width?: FieldWidth | undefined;
    readonly disabled?: boolean | undefined;
    readonly dir?: "ltr" | "rtl" | undefined;
  },
) =>
  h.select
    .attr("aria-label", options.label)
    .attr("dir", options.dir)
    .attr("data-slot", "select")
    .disabled(options.disabled ?? false)
    .class(
      mergeClasses(
        options.width === undefined || options.width === "full" ? "w-full" : options.width,
        FIELD_CORE,
        SIZES[options.size ?? "default"],
        CHEVRON,
        "cursor-pointer leading-none",
      ),
    )
    .value(options.value)
    .on("change", ({ value }) => {
      const picked = options.options.find((option) => option.value === value);
      return picked === undefined ? undefined : options.onChange(picked.value);
    })
    .children(
      options.options.map((option) =>
        h.option
          .key(option.value)
          .attr("value", option.value)
          .attr("disabled", option.disabled ? "" : undefined)
          .attr("dir", option.dir)
          .children(option.label),
      ),
    );
