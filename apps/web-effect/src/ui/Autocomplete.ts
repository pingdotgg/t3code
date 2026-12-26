import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Autocomplete as KitAutocomplete, type AutocompleteEvents } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import type { InputSize } from "./Input.ts";
import { CONTROL, groupClass } from "./InputGroup.ts";
import {
  POPUP_SURFACE,
  POPUP_TRANSITION,
  ANCHOR_HIDDEN,
  POSITIONER_SLOT,
  mergeClasses,
} from "./internal.ts";

// apps/web's autocomplete.tsx look over ui-kit's `Autocomplete`: free text with suggestions. The
// text is the value; picking a suggestion fills it. In the kit `view`: `Input`, then `Content`.

export const Root = KitAutocomplete;

export type AutocompleteParts = Component.Headless.Parts<typeof KitAutocomplete>;

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onOpen: () => M | undefined;
      readonly onClose: () => M | undefined;
      readonly onUpdate: (value: string) => M | undefined;
    },
  ) =>
  (event: AutocompleteEvents): M | undefined => {
    switch (event._tag) {
      case "RequestedOpen":
        return handlers.onOpen();
      case "RequestedClose":
        return handlers.onClose();
      case "Updated":
        return handlers.onUpdate(event.value);
      default:
        return undefined;
    }
  };

/** The input in a bordered group, with an optional clear button. */
export const Input = <M>(
  h: Html.H<M>,
  autocomplete: Pick<AutocompleteParts, "inputGroup" | "input" | "clear">,
  options: {
    readonly label: string;
    readonly placeholder?: string | undefined;
    readonly size?: InputSize | undefined;
    readonly clear?: boolean | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
  },
) =>
  autocomplete
    .inputGroup(
      h.div.attr("data-slot", "autocomplete-group").class(mergeClasses(groupClass(options))),
    )
    .children(
      autocomplete.input(
        h.input
          .attr("data-slot", "autocomplete-input")
          .attr("aria-label", options.label)
          .attr("placeholder", options.placeholder)
          .class(mergeClasses(CONTROL)),
      ),
      options.clear
        ? (autocomplete
            .clear({
              element: h.button
                .attr(
                  "aria-label",
                  (options.resolve ?? mSource)(msg({ context: "button, clears the input" })`Clear`),
                )
                .class(
                  "me-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground",
                ),
            })
            ?.children(Icons.x(h, 11)) ?? null)
        : null,
    );

/** The positioned popup; `children` go inside the list, `empty` shows when nothing matches. */
export const Content = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  autocomplete: Pick<AutocompleteParts, "positioner" | "popup" | "list" | "empty">,
  options: { readonly empty?: string | undefined; readonly children: C },
) =>
  autocomplete
    .positioner(
      h.div
        .attr("data-slot", POSITIONER_SLOT)
        .class(mergeClasses("z-[130] outline-none", ANCHOR_HIDDEN)),
    )
    .children(
      autocomplete
        .popup(
          h.div
            .attr("data-slot", "autocomplete-popup")
            .class(
              mergeClasses(
                POPUP_SURFACE,
                POPUP_TRANSITION,
                "min-w-(--anchor-width) max-h-(--available-height) scrollbar-gutter-stable overflow-y-auto p-1",
              ),
            ),
        )
        .children(
          options.empty === undefined ? null : Empty(h, autocomplete).children(options.empty),
          autocomplete.list(h.div).children(options.children),
        ),
    );

/** One suggestion; `value` must be in the autocomplete's `items`. */
export const Item = <M>(
  h: Html.H<M>,
  autocomplete: Pick<AutocompleteParts, "item">,
  options: { readonly value: string; readonly label: string },
) =>
  autocomplete
    .item({
      element: h.div
        .attr("data-slot", "autocomplete-item")
        .class(
          mergeClasses(
            "flex min-h-7 cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-sm text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground",
          ),
        ),
      value: options.value,
    })
    .children(h.span.class("min-w-0 truncate").children(options.label));

/** The "nothing matches" line; the kit hides it while the list has items. */
export const Empty = <M>(h: Html.H<M>, autocomplete: Pick<AutocompleteParts, "empty">) =>
  autocomplete.empty(
    h.div
      .attr("data-slot", "autocomplete-empty")
      .class(mergeClasses("px-2 py-3 text-center text-xs text-muted-foreground empty:hidden")),
  );
