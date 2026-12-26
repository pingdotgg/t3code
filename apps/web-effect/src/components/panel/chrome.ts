import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { Button, Toggle, Tooltip, type ButtonSize, type ToggleSize } from "../../ui/index.ts";

/** apps/web's FILE_SURFACE_SUBHEADER_CLASS as the inline right panel draws it: the row under the tab
 * bar with a surface's path and controls. */
export const SUBHEADER_CLASS =
  "mb-3 flex h-7 min-h-7 shrink-0 items-center gap-2 border-b border-b-transparent bg-background px-3";

/** Which of a component's tooltips is open; a component keeps one, as apps/web's shared tooltip. */
export const OpenTooltip = Schema.NullOr(Schema.String);

/** A component's open tooltip and the messages that ask to change it. */
export interface Tips<M> {
  readonly openId: string | null;
  readonly onOpen: (id: string) => M;
  readonly onClose: (id: string) => M;
}

/** The reducer half of `Tips`: a close only applies to the tooltip that is open. */
export const closedTooltip = (openId: string | null, id: string) => (openId === id ? null : openId);

/**
 * apps/web's SharedTooltipTrigger: the label above the control after 600ms. `trigger` stacks the
 * tooltip's trigger part on the control's own element.
 */
export const WithTooltip = <M>(
  h: Html.H<M>,
  tips: Tips<M>,
  options: {
    readonly id: string;
    readonly label: string | View.Content<M>;
    readonly side?: "top" | "bottom" | "left" | "right" | undefined;
    readonly sideOffset?: number;
    readonly trigger: (tooltip: Tooltip.TooltipParts) => View.Content<M>;
  },
) =>
  Tooltip.Root(h, {
    key: options.id,
    props: {
      open: tips.openId === options.id,
      sideOffset: options.sideOffset ?? 4,
      side: options.side ?? "top",
    },
    onEmit: {
      RequestedOpen: () => tips.onOpen(options.id),
      RequestedClose: () => tips.onClose(options.id),
    },
    view: (tooltip) =>
      h.span
        .class("contents")
        .children(
          options.trigger(tooltip),
          Tooltip.Content(h, tooltip, { children: [options.label] }),
        ),
  });

/** apps/web's FileSurfaceAction (no `pressed`): a ghost icon button with its label as tooltip. */
export const IconButton = <M>(
  h: Html.H<M>,
  tips: Tips<M>,
  options: {
    readonly id: string;
    readonly label: string;
    /** The tooltip, when it differs from the accessible name. */
    readonly tooltip?: string;
    readonly onPress: M;
    readonly disabled?: boolean;
    readonly size?: ButtonSize;
    readonly variant?: "ghost" | "ghost-muted" | "secondary";
    readonly children: View.Content<M>;
  },
) =>
  WithTooltip(h, tips, {
    id: options.id,
    label: options.tooltip ?? options.label,
    trigger: (tooltip) =>
      Button(h, {
        variant: options.variant ?? "ghost",
        size: options.size ?? "icon-sm",
        onPress: options.onPress,
        disabled: options.disabled,
        element: tooltip.trigger(h.button),
      })
        .attr("aria-label", options.label)
        .class("shrink-0")
        .children(options.children),
  });

/** apps/web's FileSurfaceAction with `pressed`: a ghost toggle with its label as tooltip. */
export const IconToggle = <M>(
  h: Html.H<M>,
  tips: Tips<M>,
  options: {
    readonly id: string;
    readonly label: string;
    /** The tooltip, when it differs from the accessible name. */
    readonly tooltip?: string;
    readonly side?: "top" | "bottom";
    readonly pressed: boolean;
    readonly onToggle: M;
    readonly size?: ToggleSize;
    readonly children: View.Content<M>;
  },
) =>
  WithTooltip(h, tips, {
    id: options.id,
    label: options.tooltip ?? options.label,
    side: options.side,
    trigger: (tooltip) =>
      Toggle(h, {
        pressed: options.pressed,
        onPressedChange: () => options.onToggle,
        variant: "ghost",
        size: options.size ?? "sm",
        element: tooltip.trigger(h.button),
      })
        .attr("aria-label", options.label)
        .class("shrink-0")
        .children(options.children),
  });
