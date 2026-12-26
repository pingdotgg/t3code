import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { Empty } from "../../ui/index.ts";

/** apps/web's prompt-link LinkPage: a centered title, an optional description and actions. */
export const linkPage = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description?: string | undefined;
    readonly actions?: ReadonlyArray<View.Input<M>>;
  },
) =>
  h.main
    .attr("aria-label", options.title)
    .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background")
    .children(
      Empty(h, {
        title: options.title,
        description: options.description,
        children:
          options.actions === undefined || options.actions.length === 0
            ? []
            : [h.div.class("flex justify-center gap-2").children(...options.actions)],
      }),
    );
