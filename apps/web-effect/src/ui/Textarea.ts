import type { Html } from "effect/ui/html";

import { FIELD } from "./Input.ts";

import { mergeClasses } from "./internal.ts";

const APPEARANCES = {
  field: null,
  /** Borderless inside a composer host that draws the frame; keeps the field's focus ring. */
  composer: "min-h-12 resize-none border-0 bg-transparent px-0 shadow-none dark:bg-transparent",
  /** A comment box that grows with its text inside a host that draws the frame and focus. */
  comment:
    "field-sizing-content max-h-64 min-h-[2lh] w-full resize-none border-0 bg-transparent px-3.5 pt-3 pb-1 text-base shadow-none outline-none focus-visible:ring-0 sm:text-sm",
} as const;

/** A multi-line input. Chain `.value(...)` and `.on("input", ...)` on the result. */
export const Textarea = <M>(
  h: Html.H<M>,
  options: {
    readonly size?: "sm" | "default";
    readonly appearance?: keyof typeof APPEARANCES | undefined;
    /** Grows with its text from one line, up to 16rem. */
    readonly autosize?: boolean | undefined;
    /** Source text: monospace at the small size. */
    readonly monospace?: boolean | undefined;
  } = {},
) =>
  h.textarea
    .attr("data-slot", "textarea")
    .class(
      mergeClasses(
        FIELD,
        "resize-y",
        options.size === "sm"
          ? "min-h-16.5 max-sm:min-h-19.5 rounded-md px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)+1px)] text-xs"
          : "min-h-17.5 max-sm:min-h-20.5 px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] text-base sm:text-sm",
        APPEARANCES[options.appearance ?? "field"],
        options.autosize ? "field-sizing-content max-h-64 min-h-0 max-sm:min-h-0" : null,
        options.monospace ? "font-mono text-xs" : null,
      ),
    );
