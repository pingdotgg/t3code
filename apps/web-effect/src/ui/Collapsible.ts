import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { Collapsible as KitCollapsible, type CollapsibleEvents } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";

import { mergeClasses } from "./internal.ts";

// ui-kit's `Collapsible` owns aria-expanded/controls and the panel's size variables; these draw
// it. `SectionHeader` matches apps/web's collapsible-section-header.tsx.

export const Root = KitCollapsible;

export type CollapsibleParts = Component.Headless.Parts<typeof KitCollapsible>;

export const events =
  <M>(_h: Html.H<M>, handlers: { readonly onToggle: (open: boolean) => M | undefined }) =>
  (event: CollapsibleEvents): M | undefined =>
    event._tag === "Toggled" ? handlers.onToggle(event.open) : undefined;

/** A plain trigger; chain the label. */
export const Trigger = <M>(h: Html.H<M>, collapsible: Pick<CollapsibleParts, "trigger">) =>
  collapsible.trigger(
    h.button
      .attr("data-slot", "collapsible-trigger")
      .class(
        mergeClasses(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        ),
      ),
  );

/** The panel; `undefined` while closed. */
export const Panel = <M>(h: Html.H<M>, collapsible: Pick<CollapsibleParts, "panel">) =>
  collapsible.panel(h.div.attr("data-slot", "collapsible-panel").class(mergeClasses("min-w-0")));

export type SectionHeaderTone = "muted" | "emphasized" | "accent";

const TONES: Record<SectionHeaderTone, { readonly label: string; readonly line: string }> = {
  muted: { label: "text-sidebar-muted-foreground", line: "bg-sidebar-border/50" },
  emphasized: { label: "text-sidebar-foreground/80", line: "bg-sidebar-foreground/25" },
  accent: { label: "text-primary", line: "bg-primary/50" },
};

/**
 * A full-width section header: title, a rule, an optional count or accessory, and a chevron.
 * A header with an accessory hides its rule so the rule doesn't read as a leader.
 */
export const SectionHeader = <M>(
  h: Html.H<M>,
  collapsible: Pick<CollapsibleParts, "trigger">,
  options: {
    readonly title: View.Input<M>;
    readonly count?: number | undefined;
    readonly accessory?: View.Input<M> | undefined;
    readonly tone?: SectionHeaderTone | undefined;
    readonly variant?: "default" | "panel" | undefined;
  },
) => {
  const tone = TONES[options.tone ?? "muted"];
  const accessory =
    options.accessory ??
    (options.count === undefined
      ? null
      : h.span.class("shrink-0 tabular-nums opacity-80").children(String(options.count)));
  return collapsible
    .trigger(
      h.button
        .attr("data-slot", "collapsible-section-header")
        .class(
          mergeClasses(
            "group flex h-8 w-full cursor-pointer items-center gap-2 rounded-md text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            options.variant === "panel" ? "ps-2 pe-2.5" : "px-2",
            tone.label,
          ),
        ),
    )
    .children(
      h.span.class("min-w-0 truncate").children(options.title),
      h.span
        .attr("aria-hidden", "true")
        .class("h-px min-w-2 flex-1", tone.line, accessory === null ? "" : "invisible"),
      accessory,
      h.span
        .class(
          "inline-flex shrink-0 -rotate-90 transition-transform group-data-panel-open:rotate-0",
        )
        .children(Icons.chevronDown(h, 12)),
    );
};
