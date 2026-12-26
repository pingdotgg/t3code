import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";
import { Select as KitSelect, type SelectEvents } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import type { FieldWidth, InputSize } from "./Input.ts";
import {
  HIGHLIGHTED_FORCED_COLORS,
  POPUP_SURFACE,
  POPUP_TRANSITION,
  POSITIONER_SLOT,
  mergeClasses,
} from "./internal.ts";

// apps/web's select.tsx look over ui-kit's `Select`. For a plain form field that doesn't need the
// popup, `NativeSelect` is lighter. In the kit `view`: `Trigger`, then `Content` of `Item`s.

export const Root = KitSelect;

export type SelectParts = Component.Headless.Parts<typeof KitSelect>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onOpen: () => M | undefined;
      readonly onClose: () => M | undefined;
      readonly onPick: (value: string) => M | undefined;
    },
  ) =>
  (event: SelectEvents): M | undefined => {
    switch (event._tag) {
      case "RequestedOpen":
        return handlers.onOpen();
      case "RequestedClose":
        return handlers.onClose();
      case "Picked":
        return typeof event.value === "string" ? handlers.onPick(event.value) : undefined;
      default:
        return undefined;
    }
  };

// apps/web's selectTriggerVariants. `data-popup-open` stands in for Base UI's `data-pressed`,
// which its trigger sets while the popup is open.
const TRIGGER =
  "relative inline-flex cursor-pointer select-none items-center justify-between gap-2 rounded-lg border text-left text-base outline-none transition-[color,box-shadow,background-color] data-disabled:pointer-events-none data-disabled:opacity-64 sm:text-sm [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4";

export type SelectVariant = "default" | "ghost" | "quiet";

const TRIGGER_DEFAULT =
  "min-w-36 border-input bg-background not-dark:bg-clip-padding text-foreground shadow-xs/5 ring-ring/24 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] not-data-disabled:not-focus-visible:not-aria-invalid:not-data-popup-open:before:shadow-[0_1px_--theme(--color-black/4%)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-inset aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 dark:bg-input/32 dark:aria-invalid:ring-destructive/24 dark:not-data-disabled:not-focus-visible:not-aria-invalid:not-data-popup-open:before:shadow-[0_-1px_--theme(--color-white/6%)] [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='text-'])]:text-icon-muted [[data-disabled],:focus-visible,[aria-invalid=true],[data-popup-open]]:shadow-none";

const TRIGGER_VARIANTS: Record<SelectVariant, string> = {
  default: TRIGGER_DEFAULT,
  // Reads as text in a toolbar or header until hovered or open.
  quiet: `${TRIGGER_DEFAULT} min-w-0 border-transparent bg-transparent text-secondary-label shadow-none before:shadow-none dark:bg-transparent hover:bg-accent hover:text-foreground data-popup-open:bg-accent`,
  ghost:
    "border-transparent text-secondary-label focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent [:hover,[data-popup-open]]:bg-accent [:hover,[data-popup-open]]:text-foreground",
};

const TRIGGER_SIZES: Record<InputSize, string> = {
  compact:
    "h-7 gap-1 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
  sm: "min-h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:min-h-7",
  default: "min-h-9 px-[calc(--spacing(3)-1px)] sm:min-h-8",
  lg: "min-h-10 px-[calc(--spacing(3)-1px)] sm:min-h-9",
};

/** apps/web's SelectButton: a plain button (a menu's trigger) drawn as a select trigger. */
export const selectButtonClass = (size: InputSize = "default") =>
  mergeClasses(TRIGGER, TRIGGER_VARIANTS.default, TRIGGER_SIZES[size]);

/**
 * The trigger, showing the selected label and a chevron. Chain `aria-label` and width classes.
 * The trigger shows the `items` label, so an `Item` can carry a longer menu-only label. `icon`
 * draws before the label, as apps/web's leading `SelectValue` icons do.
 */
export const Trigger = <M>(
  h: Html.H<M>,
  select: Pick<SelectParts, "trigger" | "value" | "icon">,
  options: {
    readonly size?: InputSize | undefined;
    readonly width?: FieldWidth | undefined;
    readonly variant?: SelectVariant | undefined;
    readonly icon?: View.Content<M> | null | undefined;
    /** Drawn in place of the selected label, for a label with a muted part. */
    readonly value?: View.Content<M> | undefined;
    /** The selected label's own direction, for user text such as a project name. */
    readonly dir?: "ltr" | "rtl" | undefined;
  } = {},
) =>
  select
    .trigger(
      h.button
        .attr("data-slot", "select-trigger")
        .class(
          mergeClasses(
            TRIGGER,
            TRIGGER_VARIANTS[options.variant ?? "default"],
            TRIGGER_SIZES[options.size ?? "default"],
            options.width === undefined || options.width === "full" ? "w-full" : options.width,
          ),
        ),
    )
    .children(
      options.icon ?? null,
      options.value === undefined
        ? select.value(
            h.span
              .attr("dir", options.dir)
              .class("min-w-0 flex-1 truncate data-placeholder:text-placeholder"),
          )
        : select
            .value(
              h.span
                .attr("dir", options.dir)
                .class("min-w-0 flex-1 truncate data-placeholder:text-placeholder"),
            )
            .children(options.value),
      select
        .icon(h.span.attr("data-slot", "select-icon").class("inline-flex"))
        .children(
          Icons.chevronDown(h, 14).class("inline-block shrink-0 -me-1 text-icon-muted opacity-70"),
        ),
    );

export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  select: Pick<SelectParts, "positioner" | "popup" | "list" | "mounted">,
  options: { readonly children: C },
) =>
  select
    .positioner(
      h.div.attr("data-slot", POSITIONER_SLOT).class(mergeClasses("z-[130] outline-none")),
    )
    .children(
      select
        .popup(
          h.div
            .attr("data-slot", "select-popup")
            .class(
              mergeClasses(
                POPUP_SURFACE,
                POPUP_TRANSITION,
                "min-w-(--anchor-width) max-h-(--available-height) overflow-y-auto p-1",
              ),
            ),
        )
        // As Base UI's selects: the options mount only while the popup shows.
        .children(select.list(h.div).children(select.mounted ? options.children : null)),
    );

/**
 * One option; the selected one is tinted, with no check column, as apps/web's `SelectItem`.
 * `value` must be in the select's `items`. The trigger shows that entry's `label`, so `label`
 * here can say more in the list only, such as "Comfortable (default)" for "Comfortable".
 * `icon` draws before it, muted.
 */
export const Item = <M>(
  h: Html.H<M>,
  select: Pick<SelectParts, "item" | "itemText">,
  options: {
    readonly value: string;
    readonly label: string;
    readonly icon?: View.Content<M> | null | undefined;
    /** After the text, outside what the trigger shows, such as a size beside its name. */
    readonly trailing?: View.Content<M> | null | undefined;
  },
) =>
  select
    .item({
      element: h.div
        .attr("data-slot", "select-item")
        .class(
          mergeClasses(
            "flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-base outline-none data-selected:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm",
            HIGHLIGHTED_FORCED_COLORS,
          ),
        ),
      value: options.value,
    })
    .children(
      select
        .itemText(
          h.div
            .attr("data-slot", "select-item-text")
            // A right-to-left name, such as a Hebrew project, reads right to left as apps/web.
            .attr(
              "dir",
              hasRightToLeftLetter(options.label) ? textDirection(options.label) : undefined,
            )
            .class(
              "min-w-0 flex-1",
              options.icon
                ? "flex items-center gap-2 [&>[aria-hidden]:not([class*='text-'])]:text-muted-foreground"
                : "",
            ),
        )
        .children(options.icon ?? null, options.label),
      options.trailing ?? null,
    );
