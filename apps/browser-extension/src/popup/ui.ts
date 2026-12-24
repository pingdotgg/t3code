import type * as Html from "effect/ui/html/Html";
import { Button as KitButton, Input as KitInput, Switch as KitSwitch } from "effect/ui/kit";

// The popup's controls on `effect/ui/kit`, styled by popup.css.

export const Button = <M>(
  h: Html.H<M>,
  options: {
    readonly variant?: "primary" | "quiet" | "danger" | "ghost";
    readonly onPress?: M;
    readonly type?: "button" | "submit";
    readonly disabled?: boolean;
    readonly wide?: boolean;
  } = {},
) =>
  KitButton(h, {
    element: h.button.class(
      "button",
      `button-${options.variant ?? "quiet"}`,
      options.wide === true && "button-wide",
    ),
    props: { type: options.type ?? "button", disabled: options.disabled === true },
    ...(options.onPress === undefined ? {} : { onPress: options.onPress }),
  });

/** An icon in the text colour; `name` picks its `icon-*` rule in popup.css. */
export const Icon = <M>(h: Html.H<M>, name: string) =>
  h.span.class("icon", `icon-${name}`).attr("aria-hidden", "true");

/** A button that shows only its icon, so `label` names it for screen readers and on hover. */
export const IconButton = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: string;
    readonly label: string;
    readonly onPress: M;
    readonly danger?: boolean;
  },
) =>
  KitButton(h, {
    element: h.button.class("button", "button-icon", options.danger === true && "button-danger"),
    props: { type: "button" },
    onPress: options.onPress,
  })
    .attr("aria-label", options.label)
    .attr("title", options.label)
    .children(Icon(h, options.icon));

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
