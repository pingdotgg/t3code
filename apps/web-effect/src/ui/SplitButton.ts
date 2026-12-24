import type * as Html from "effect/ui/html/Html";

import { Icons } from "../components/Icons.ts";
import { Button, type ButtonSize, type ButtonVariant } from "./Button.ts";
import * as Menu from "./Menu.ts";

// A primary action joined to a menu of alternatives, such as merge strategies or
// commit/commit-and-push. The menu is ui-kit's `Menu`; the caller owns `open`.

export interface SplitButtonItem {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly variant?: "default" | "destructive" | undefined;
}

export const SplitButton = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly label: string;
    readonly onPress: M;
    readonly disabled?: boolean | undefined;
    readonly variant?: ButtonVariant | undefined;
    readonly size?: Extract<ButtonSize, "micro" | "compact" | "xs" | "sm" | "default"> | undefined;
    /** The chevron's accessible name. */
    readonly menuLabel: string;
    readonly open: boolean;
    readonly items: ReadonlyArray<SplitButtonItem>;
    readonly onOpen: () => M | undefined;
    readonly onClose: () => M | undefined;
    readonly onPick: (value: string) => M | undefined;
  },
) => {
  const size = options.size ?? "sm";
  const variant = options.variant ?? "default";
  return h.div
    .attr("data-slot", "split-button")
    .class("inline-flex shrink-0 items-stretch")
    .children(
      Button(h, { variant, size, onPress: options.onPress, disabled: options.disabled })
        .class("rounded-e-none")
        .children(options.label),
      Menu.Root(h, {
        key: options.key,
        props: {
          open: options.open,
          items: options.items.map(({ value, label, disabled }) => ({ value, label, disabled })),
          align: "end",
          disabled: options.disabled,
        },
        onEmit: Menu.events(h, {
          onOpen: () => options.onOpen(),
          onClose: options.onClose,
          onPick: (value) => options.onPick(value),
        }),
        view: (menu) =>
          h.div.class("contents").children(
            Button(h, {
              variant,
              size,
              padding: "tight",
              disabled: options.disabled,
              element: menu.trigger({ element: h.button }),
            })
              .attr("aria-label", options.menuLabel)
              .class("-ms-px rounded-s-none border-s-black/10")
              .children(Icons.chevronDown(h, 12)),
            Menu.Popup(h, menu).children(
              options.items.map((item) =>
                Menu.Item(h, menu, { value: item.value, variant: item.variant }).children(
                  item.label,
                ),
              ),
            ),
          ),
      }),
    );
};
