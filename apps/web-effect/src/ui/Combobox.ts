import type { Component, View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Combobox as KitCombobox, type ComboboxEvents } from "@effect/ui-kit";

import { Icons } from "../components/Icons.ts";
import { inputClass, type InputSize } from "./Input.ts";
import { CONTROL, groupClass } from "./InputGroup.ts";
import { POPUP_SURFACE, POPUP_TRANSITION, POSITIONER_SLOT, withBaseClass } from "./internal.ts";

// apps/web's combobox.tsx look over ui-kit's `Combobox`, which owns filtering, highlight, ARIA
// and the form value. In the kit `view`: `Input` (or `Trigger`), then `Content` of `Item`s.

export const Root = KitCombobox;

export type ComboboxParts = Component.Headless.Parts<typeof KitCombobox>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onOpen: () => M | undefined;
      readonly onClose: () => M | undefined;
      readonly onPick: (value: string | null) => M | undefined;
      readonly onInputValue: (text: string) => M | undefined;
    },
  ) =>
  (event: ComboboxEvents): M | undefined => {
    switch (event._tag) {
      case "RequestedOpen":
        return handlers.onOpen();
      case "RequestedClose":
        return handlers.onClose();
      case "Picked":
        return handlers.onPick(typeof event.value === "string" ? event.value : null);
      case "RequestedInputValue":
        return handlers.onInputValue(event.inputValue);
      default:
        return undefined;
    }
  };

const ITEM =
  "grid min-h-7 cursor-pointer select-none grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-sm text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground";

/** The input with an optional clear button and the chevron trigger, in one bordered group. */
export const Input = <M>(
  h: Html.H<M>,
  combobox: Pick<ComboboxParts, "inputGroup" | "input" | "clear" | "trigger" | "icon">,
  options: {
    readonly label: string;
    readonly placeholder?: string | undefined;
    readonly size?: InputSize | undefined;
    readonly clear?: boolean | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: MFunctionType | undefined;
  },
) =>
  combobox
    .inputGroup(withBaseClass(h.div.attr("data-slot", "combobox-group"), groupClass(options)))
    .children(
      combobox.input(
        withBaseClass(
          h.input
            .attr("data-slot", "combobox-input")
            .attr("aria-label", options.label)
            .attr("placeholder", options.placeholder),
          CONTROL,
        ),
      ),
      options.clear
        ? (combobox
            .clear({
              element: h.button
                .attr(
                  "aria-label",
                  (options.resolve ?? mFallback)(
                    msg("Clear", { $context: "button, clears the input" }),
                  ),
                )
                .class(
                  "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground",
                ),
            })
            ?.children(Icons.x(h, 11)) ?? null)
        : null,
      combobox
        .trigger(
          h.button
            .attr(
              "aria-label",
              (options.resolve ?? mFallback)(
                msg("Show {label} options", { label: options.label.toLowerCase() }),
              ),
            )
            .attr("tabindex", "-1")
            .class(
              "inline-flex h-full shrink-0 cursor-pointer items-center px-2 text-muted-foreground hover:text-foreground",
            ),
        )
        .children(combobox.icon(h.span.class("inline-flex")).children(Icons.chevronDown(h, 12))),
    );

/** A select-like button showing the value, for `inputInPopup` comboboxes. */
export const Trigger = <M>(
  h: Html.H<M>,
  combobox: Pick<ComboboxParts, "trigger" | "value" | "icon">,
  options: { readonly size?: InputSize | undefined } = {},
) =>
  combobox
    .trigger(
      withBaseClass(
        h.button.attr("data-slot", "combobox-trigger"),
        inputClass(options),
        "inline-flex cursor-pointer items-center justify-between gap-2 text-left data-popup-open:border-ring",
      ),
    )
    .children(
      combobox.value(h.span.class("min-w-0 flex-1 truncate data-placeholder:text-placeholder")),
      combobox
        .icon(h.span.class("inline-flex shrink-0 opacity-70"))
        .children(Icons.chevronDown(h, 12)),
    );

/** The positioned popup; `children` go inside the list, `empty` shows when nothing matches. */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  combobox: Pick<ComboboxParts, "positioner" | "popup" | "list" | "empty">,
  options: {
    readonly empty?: string | undefined;
    readonly resolve?: MFunctionType | undefined;
    readonly children: C;
  },
) =>
  combobox
    .positioner(withBaseClass(h.div.attr("data-slot", POSITIONER_SLOT), "z-[130] outline-none"))
    .children(
      combobox
        .popup(
          withBaseClass(
            h.div.attr("data-slot", "combobox-popup"),
            POPUP_SURFACE,
            POPUP_TRANSITION,
            "min-w-(--anchor-width) max-h-(--available-height) overflow-y-auto p-1",
          ),
        )
        .children(
          Empty(h, combobox).children(
            options.empty ?? (options.resolve ?? mFallback)(msg("No results")),
          ),
          combobox.list(h.div).children(options.children),
        ),
    );

/** One option, with a check while selected; `value` must be in the combobox's `items`. */
export const Item = <M>(
  h: Html.H<M>,
  combobox: Pick<ComboboxParts, "item" | "itemIndicator">,
  options: { readonly value: string; readonly label: string },
) =>
  combobox
    .item({
      element: withBaseClass(h.div.attr("data-slot", "combobox-item"), ITEM),
      value: options.value,
    })
    .children(
      combobox
        .itemIndicator({
          element: h.span.class("col-start-1 flex data-unchecked:invisible"),
          value: options.value,
          keepMounted: true,
        })
        ?.children(Icons.check(h, 12)) ?? null,
      h.span.class("col-start-2 min-w-0 truncate").children(options.label),
    );

/** The "nothing matches" line; the kit hides it while the list has items. */
export const Empty = <M>(h: Html.H<M>, combobox: Pick<ComboboxParts, "empty">) =>
  combobox.empty(
    withBaseClass(
      h.div.attr("data-slot", "combobox-empty"),
      "px-2 py-3 text-center text-xs text-muted-foreground empty:hidden",
    ),
  );

/** A picked value in a `multiple` combobox, with its remove button. */
export const Chip = <M>(
  h: Html.H<M>,
  combobox: Pick<ComboboxParts, "chip" | "chipRemove">,
  options: {
    readonly value: string;
    readonly label: string;
    readonly resolve?: MFunctionType | undefined;
  },
) =>
  combobox
    .chip({
      element: withBaseClass(
        h.div.attr("data-slot", "combobox-chip"),
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-accent ps-1.5 pe-0.5 text-xs text-accent-foreground outline-none data-highlighted:ring-2 data-highlighted:ring-ring",
      ),
      value: options.value,
    })
    .children(
      options.label,
      combobox
        .chipRemove({
          element: h.button
            .attr(
              "aria-label",
              (options.resolve ?? mFallback)(msg("Remove {label}", { label: options.label })),
            )
            .class(
              "inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground",
            ),
          value: options.value,
        })
        .children(Icons.x(h, 9)),
    );
