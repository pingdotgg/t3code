import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { mergeClasses } from "./internal.ts";

/**
 * apps/web's PickerRowContent: a picker row's icon centred on its title's line, with the
 * description under the title rather than under the icon.
 */
export const PickerRowContent = <M>(
  h: Html.H<M>,
  options: {
    readonly icon?: View.Input<M> | undefined;
    readonly title: View.Input<M>;
    readonly description?: View.Input<M> | undefined;
    readonly variant?: "default" | "palette" | undefined;
    /** Layout only, such as a margin. */
    readonly class?: string | undefined;
  },
) => {
  const icon = options.icon;
  const hasIcon = icon !== undefined && icon !== null && typeof icon !== "boolean";
  return h.span
    .class(
      mergeClasses(
        "grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center",
        hasIcon ? "gap-x-2" : "",
        options.class ?? "",
      ),
    )
    .children(
      hasIcon ? h.span.class("flex min-h-5 items-center").children(icon) : null,
      h.span
        .class(
          "col-start-2 flex min-w-0 items-center gap-1.5",
          options.variant === "palette" ? "text-sm text-foreground" : "",
        )
        .children(options.title),
      options.description === undefined || options.description === null
        ? null
        : h.span.class("col-start-2 flex min-w-0 flex-col").children(options.description),
    );
};
