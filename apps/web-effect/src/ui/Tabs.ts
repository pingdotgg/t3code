import type { Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Tabs as KitTabs } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// Tabs over ui-kit's `Tabs`, which owns roving focus, ARIA and the active panel. `segmented` is a
// pill track (apps/web's toggle-group tabs); `underline` is a bordered strip.

export const Root = KitTabs;

export type TabsParts = Component.Headless.Parts<typeof KitTabs>;
export type TabsVariant = "segmented" | "underline";

export const List = <M>(
  h: Html.H<M>,
  tabs: Pick<TabsParts, "list">,
  options: { readonly variant?: TabsVariant } = {},
) =>
  tabs.list(
    withBaseClass(
      h.div.attr("data-slot", "tabs-list").attr("data-variant", options.variant ?? "segmented"),
      "group/tabs-list relative inline-flex w-fit items-center text-muted-foreground",
      options.variant === "underline"
        ? "gap-4 border-b border-border"
        : "gap-0.5 rounded-lg bg-muted p-0.5",
    ),
  );

export const Tab = <M>(
  h: Html.H<M>,
  tabs: Pick<TabsParts, "tab">,
  options: { readonly value: string },
) =>
  tabs.tab({
    element: withBaseClass(
      h.button.attr("data-slot", "tab"),
      "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap text-xs font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 aria-selected:text-foreground",
      "group-data-[variant=segmented]/tabs-list:h-6 group-data-[variant=segmented]/tabs-list:rounded-md group-data-[variant=segmented]/tabs-list:px-2.5 group-data-[variant=segmented]/tabs-list:aria-selected:bg-background group-data-[variant=segmented]/tabs-list:aria-selected:shadow-xs/10 dark:group-data-[variant=segmented]/tabs-list:aria-selected:bg-input/72",
      "group-data-[variant=underline]/tabs-list:h-8 group-data-[variant=underline]/tabs-list:-mb-px group-data-[variant=underline]/tabs-list:border-b-2 group-data-[variant=underline]/tabs-list:border-transparent group-data-[variant=underline]/tabs-list:aria-selected:border-foreground",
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
    element: withBaseClass(h.div.attr("data-slot", "tabs-panel"), "outline-none"),
    value: options.value,
  });
