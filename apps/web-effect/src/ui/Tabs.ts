import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import { Tabs as KitTabs } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// Tabs over ui-kit's `Tabs`, which owns roving focus, ARIA and the active panel, drawn as an
// underlined strip. A pill track of choices is `ToggleGroup.SegmentedControl`.

export const Root = KitTabs;

export type TabsParts = Component.Headless.Parts<typeof KitTabs>;

export const List = <M>(h: Html.H<M>, tabs: Pick<TabsParts, "list">) =>
  tabs.list(
    h.div
      .attr("data-slot", "tabs-list")
      .class(
        mergeClasses(
          "relative inline-flex w-fit items-center gap-4 border-b border-border text-muted-foreground",
        ),
      ),
  );

export const Tab = <M>(
  h: Html.H<M>,
  tabs: Pick<TabsParts, "tab">,
  options: { readonly value: string },
) =>
  tabs.tab({
    element: h.button
      .attr("data-slot", "tab")
      .class(
        mergeClasses(
          "relative -mb-px inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap border-b-2 border-transparent text-xs font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 aria-selected:border-foreground aria-selected:text-foreground",
        ),
      ),
    value: options.value,
  });

/** The active tab's panel; `undefined` for the others. */
export const Panel = <M>(
  h: Html.H<M>,
  tabs: Pick<TabsParts, "panel">,
  options: { readonly value: string },
) =>
  tabs.panel({
    element: h.div.attr("data-slot", "tabs-panel").class(mergeClasses("outline-none")),
    value: options.value,
  });
