import type * as Html from "effect/ui/html/Html";
import { foldSearchText } from "@t3tools/shared/path";
import { PICKER_HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import type { M } from "gt-i18n";

import { comboboxContains } from "../../lib/comboboxFilter.ts";
import { Combobox } from "../../ui/index.ts";

/** apps/web's CatalogCombobox: a searchable pick from a catalog, by name or id. */
export const catalogCombobox = <Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly key: string;
    readonly items: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly value: string;
    readonly open: boolean;
    readonly query: string;
    readonly label: string;
    readonly placeholder: string;
    readonly empty: string;
    readonly showIds: boolean;
    readonly onOpen: Msg;
    readonly onClose: Msg;
    readonly onPick: (value: string) => Msg;
    readonly onQuery: (value: string) => Msg;
  },
) => {
  const picked = options.items.find((entry) => entry.id === options.value);
  const text = options.open ? options.query : (picked?.name ?? "");
  // The collator compares in the system language, where Turkish keeps I and i apart.
  const needle = foldSearchText(text.trim());
  const listed = options.items.filter(
    (entry) =>
      entry.name === picked?.name ||
      comboboxContains(foldSearchText(entry.name), needle) ||
      comboboxContains(foldSearchText(entry.id), needle),
  );
  const toItem = (entry: { readonly id: string; readonly name: string }) => ({
    value: entry.id,
    label: entry.name,
  });
  return Combobox.Root(h, {
    key: options.key,
    props: {
      open: options.open,
      inputValue: text,
      items: options.items.map(toItem),
      filteredItems: (text === (picked?.name ?? "") ? options.items : listed).map(toItem),
      value: picked === undefined ? null : picked.id,
      autoHighlight: true,
    },
    onEmit: Combobox.events(h, {
      onOpen: () => options.onOpen,
      onClose: () => options.onClose,
      onPick: (value) => options.onPick(value ?? ""),
      onInputValue: (value) => options.onQuery(value),
    }),
    view: (combobox) =>
      h.div.class("contents").children(
        Combobox.Input(h, combobox, {
          label: options.label,
          placeholder: options.placeholder,
          size: "sm",
          resolve: m,
        }),
        Combobox.Content(h, combobox, {
          empty: options.empty,
          resolve: m,
          children: combobox.items.map(({ value, label }) =>
            combobox
              .item({
                element: h.div.class(
                  "flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-sm text-foreground outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/[0.08]",
                  PICKER_HIGHLIGHTED_FORCED_COLORS,
                ),
                value,
              })
              .children(
                h.span
                  .class("flex min-w-0 flex-col")
                  .children(
                    h.span.class("truncate").children(label),
                    options.showIds && value !== "" && value !== label
                      ? h.span.class("truncate text-xs text-muted-foreground").children(value)
                      : null,
                  ),
              ),
          ),
        }),
      ),
  });
};
