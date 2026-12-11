import type { Html } from "effect/ui/html";
import { Button as KitButton, Input as KitInput, Switch as KitSwitch } from "effect/ui/kit";

// The popup's controls on `effect/ui/kit`, styled by popup.css.

export const Button = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: "primary" | "quiet" | "danger";
    readonly onPress?: M;
    readonly type?: "button" | "submit";
    readonly disabled?: boolean;
  } = {},
) =>
  KitButton(h, {
    element: h.button.class("button", `button-${options.variant ?? "quiet"}`),
    props: { type: options.type ?? "button", disabled: options.disabled === true },
    ...(options.onPress === undefined ? {} : { onPress: options.onPress }),
  });

export const TextInput = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    readonly onUpdate: (value: string) => M;
    readonly disabled?: boolean;
  },
) =>
  KitInput(h, {
    element: h.input.class("input"),
    props: { value: options.value, disabled: options.disabled === true },
    onUpdate: ({ value }) => options.onUpdate(value),
  });

/** A labelled on/off setting; its children are the label. */
export const Toggle = <M>(
  h: Html.H<M>,
  options: { readonly checked: boolean; readonly onToggle: (checked: boolean) => M },
) =>
  KitSwitch(h, {
    props: { checked: options.checked },
    onToggle: ({ checked }) => options.onToggle(checked),
    view: (parts) =>
      h.label
        .class("setting")
        .children(
          parts.root(h.button.class("switch")).children(parts.thumb(h.span.class("switch-thumb"))),
        ),
  });
