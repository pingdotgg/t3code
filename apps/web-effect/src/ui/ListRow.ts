import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { Button as KitButton, type ButtonElement } from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// The list row shared by the sidebar, settings lists, file trees and pickers: a leading icon, a
// title with optional description, trailing meta and actions. With `onPress` the main area is a
// button stretched over the row; actions sit above it, so buttons never nest.

export type ListRowTone = "default" | "sidebar";
export type ListRowDensity = "compact" | "default" | "comfortable";

const TONES: Record<ListRowTone, string> = {
  default: "text-foreground hover:bg-accent/60 data-active:bg-accent",
  sidebar: "text-sidebar-foreground hover:bg-sidebar-row-hover data-active:bg-sidebar-row-selected",
};

const MUTED: Record<ListRowTone, string> = {
  default: "text-muted-foreground",
  sidebar: "text-sidebar-muted-foreground",
};

const DENSITY: Record<ListRowDensity, string> = {
  compact: "min-h-7 px-2 py-1 text-xs",
  default: "min-h-8 px-2.5 py-1.5 text-[13px]",
  comfortable: "min-h-10 px-3 py-2 text-sm",
};

export type ListRowRoot<M> = Html.Element<M, never, Html.EventsOf<"div">, HTMLDivElement, "div">;

/** The modifier keys held when the row was pressed, for Shift/Cmd-click selection. */
export interface ListRowPress {
  readonly shift: boolean;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
}

const PRESS =
  "flex min-w-0 flex-1 items-center gap-2 text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring disabled:cursor-default";

export const ListRow = <M>(
  h: Html.H<M>,
  options: {
    readonly title: View.Input<M>;
    readonly description?: View.Input<M> | undefined;
    readonly icon?: View.Input<M> | undefined;
    /** Small trailing text such as a count or time; hidden while actions are revealed. */
    readonly meta?: View.Input<M> | undefined;
    /** Trailing buttons. With `revealActions` they show on hover or keyboard focus only. */
    readonly actions?: View.Input<M> | undefined;
    readonly revealActions?: boolean | undefined;
    readonly onPress?: M | undefined;
    /** Like `onPress`, with the modifier keys; takes precedence over `onPress`. */
    readonly onPressWith?: ((press: ListRowPress) => M | undefined) | undefined;
    /**
     * Adds attributes (role, id, aria-*) and drag/drop/contextmenu handlers to the press element.
     * Don't add `click` here: the row sets it.
     */
    readonly decorate?: ((element: ButtonElement<M>) => ButtonElement<M>) | undefined;
    /** The same for the row root, e.g. a `contextmenu` or `dropTarget` covering the actions. */
    readonly decorateRoot?: ((element: ListRowRoot<M>) => ListRowRoot<M>) | undefined;
    /** The main button's accessible name; defaults to its text. */
    readonly label?: string | undefined;
    readonly active?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly tone?: ListRowTone | undefined;
    readonly density?: ListRowDensity | undefined;
    /** Tints the row, as an unsent draft in the sidebar is. */
    readonly highlight?: "warning" | undefined;
  },
) => {
  const tone = options.tone ?? "default";
  const present = (input: View.Input<M> | undefined) => input !== undefined && input !== null;
  const body = [
    present(options.icon)
      ? h.span.class("inline-flex shrink-0 items-center", MUTED[tone]).children(options.icon)
      : null,
    h.span
      .class("flex min-w-0 flex-1 flex-col")
      .children(
        h.span.class("truncate font-medium").children(options.title),
        present(options.description)
          ? h.span.class("truncate text-[11px]", MUTED[tone]).children(options.description)
          : null,
      ),
  ];
  const reveal = options.revealActions === true;
  const decorate = options.decorate ?? ((element: ButtonElement<M>) => element);
  const { onPressWith } = options;
  const root: ListRowRoot<M> = h.div
    .attr("data-slot", "list-row")
    .attr("data-active", options.active ? "" : undefined)
    .attr("aria-disabled", options.disabled ? "true" : undefined);
  const base: ButtonElement<M> | null =
    onPressWith !== undefined
      ? h.button
          .attr("type", "button")
          .disabled(options.disabled ?? false)
          .on("click", ({ shift, meta, ctrl, alt }) => onPressWith({ shift, meta, ctrl, alt }))
      : options.onPress !== undefined
        ? KitButton(h, { onPress: options.onPress, props: { disabled: options.disabled } })
        : null;
  // The caller's decoration comes last, so its attributes win over the row's defaults.
  const press =
    base === null
      ? null
      : decorate(
          base
            .class(PRESS)
            .attr("aria-label", options.label)
            .attr("aria-current", options.active ? "true" : undefined),
        );
  return (options.decorateRoot === undefined ? root : options.decorateRoot(root))
    .class(
      "group/list-row relative flex min-w-0 items-center gap-2 rounded-md transition-colors aria-disabled:pointer-events-none aria-disabled:opacity-60",
      DENSITY[options.density ?? "default"],
      options.highlight === "warning"
        ? mergeClasses(TONES[tone], "bg-warning/4 hover:bg-warning/8")
        : TONES[tone],
    )
    .children(
      press === null
        ? h.span.class("flex min-w-0 flex-1 items-center gap-2").children(body)
        : press.children(body),
      present(options.meta)
        ? h.span
            .class(
              "relative shrink-0 text-[11px] tabular-nums",
              MUTED[tone],
              reveal && present(options.actions)
                ? "group-hover/list-row:hidden group-focus-within/list-row:hidden"
                : "",
            )
            .children(options.meta)
        : null,
      present(options.actions)
        ? h.span
            .class(
              "relative z-10 flex shrink-0 items-center gap-0.5",
              reveal
                ? "hidden group-hover/list-row:flex group-focus-within/list-row:flex pointer-coarse:flex"
                : "",
            )
            .children(options.actions)
        : null,
    );
};
