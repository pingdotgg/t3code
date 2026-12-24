import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import { Autocomplete as KitAutocomplete, AutocompleteEvents } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import { mergeClasses } from "./internal.ts";
import { Kbd, KbdGroup } from "./Kbd.ts";

// apps/web's command.tsx `Command` (no dialog): ui-kit's `Autocomplete` drawn inline and always
// open, the first item highlighted, Enter or a press picking. Rows draw their own content, so an
// item's label is its value, which is what a pick reports. In the kit `view`: `Input`, then `List`
// of `Item`s.

export const Root = KitAutocomplete;

export type CommandParts = Component.Headless.Parts<typeof KitAutocomplete>;

/** apps/web's Command defaults; spread under the caller's `value` and `items`. */
export const props = {
  open: true,
  inline: true,
  mode: "none",
  autoHighlight: "always",
  keepHighlight: true,
} as const;

/** The items for `values`, each its own label so a pick reports it. */
export const itemsOf = (
  values: ReadonlyArray<{ readonly value: string; readonly disabled?: boolean | undefined }>,
) => values.map(({ value, disabled }) => ({ value, label: value, disabled }));

export const events =
  <M>(
    _h: Html.H<M>,
    handlers: {
      readonly onUpdate: (text: string) => M | undefined;
      readonly onPick: (value: string) => M | undefined;
    },
  ) =>
  (event: AutocompleteEvents): M | undefined =>
    event._tag !== "Updated"
      ? undefined
      : event.reason === "item-press"
        ? handlers.onPick(event.value)
        : handlers.onUpdate(event.value);

/** For tests: the event a typed `text` sends. */
export const typed = (text: string) =>
  AutocompleteEvents.Updated({ value: text, reason: "input-change" });

/** For tests: the event picking `value` sends. */
export const picked = (value: string) =>
  AutocompleteEvents.Updated({ value, reason: "item-press" });

/** apps/web's CommandInput: a borderless search field with a magnifier, focused on open. */
export const Input = <M>(
  h: Html.H<M>,
  command: Pick<CommandParts, "input">,
  /** apps/web names the field by its placeholder; `label` overrides that. */
  options: { readonly label?: string | undefined; readonly placeholder?: string | undefined },
) =>
  h.div.class("px-2 py-1.5").children(
    h.div
      .attr("data-slot", "command-input")
      .class(
        "relative flex h-10 w-full items-center text-foreground has-disabled:opacity-64 sm:h-9",
      )
      .children(
        h.span
          .attr("aria-hidden", "true")
          .class(
            "pointer-events-none absolute inset-y-0 start-px flex items-center ps-3 text-icon-muted opacity-80",
          )
          .children(Icons.search(h, 16)),
        command.input(
          h.input
            .attr("autofocus", "")
            .attr("aria-label", options.label)
            .attr("placeholder", options.placeholder)
            .attr("dir", "auto")
            .class(
              "h-full w-full min-w-0 bg-transparent pl-9 pr-3 text-base outline-none placeholder:text-placeholder disabled:cursor-not-allowed sm:text-sm",
            ),
        ),
      ),
  );

/** apps/web's CommandList: the listbox, scrolling past `max-h-80`. Chain its children. */
export const List = <M>(h: Html.H<M>, command: Pick<CommandParts, "list">) =>
  command.list(
    h.div
      .attr("data-slot", "command-list")
      .class("max-h-80 overflow-y-auto not-empty:scroll-py-2 not-empty:p-2"),
  );

/** apps/web's CommandItem; `value` must be in the command's `items`. */
export const Item = <M>(
  h: Html.H<M>,
  command: Pick<CommandParts, "item">,
  options: { readonly value: string },
) =>
  command.item({
    element: h.div
      .attr("data-slot", "command-item")
      .class(
        mergeClasses(
          "flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1.5 text-base text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-(--contrast-command-highlight) data-highlighted:text-foreground sm:min-h-7 sm:text-sm",
        ),
      ),
    value: options.value,
  });

/** apps/web's CommandShortcut: "Ctrl+Shift+N" and "⌘⇧N" draw one key cap each. */
export const Shortcut = <M>(h: Html.H<M>, label: string) =>
  KbdGroup(h)
    .attr("data-slot", "command-shortcut")
    .class("ms-auto shrink-0")
    .children(
      // A trailing "+" is the plus key itself.
      label.split(/\+(?!$)|(?<=[⌃⌥⇧⌘])/).map((key, index, keys) =>
        Kbd(h)
          .key(index === keys.length - 1 ? "key" : `${index}:${key}`)
          .children(key),
      ),
    );
