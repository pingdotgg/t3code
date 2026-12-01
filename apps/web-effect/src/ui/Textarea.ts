import type { Html } from "@effect/ui/html";

import { FIELD } from "./Input.ts";

import { withBaseClass } from "./internal.ts";

/** A multi-line input. Chain `.value(...)` and `.on("input", ...)` on the result. */
export const Textarea = <M>(h: Html.H<M>, options: { readonly size?: "sm" | "default" } = {}) =>
  withBaseClass(
    h.textarea.attr("data-slot", "textarea"),
    FIELD,
    "resize-y",
    options.size === "sm"
      ? "min-h-16.5 max-sm:min-h-19.5 rounded-md px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)+1px)] text-xs"
      : "min-h-17.5 max-sm:min-h-20.5 px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] text-base sm:text-sm",
  );
