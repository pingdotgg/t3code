import { KeyboardInsetView } from "app-t3uikit";
import { msg } from "gt-i18n";
import type { ComponentProps } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    KeyboardInsetView: {
      view: KeyboardInsetView;
      props: SharedViewProps & {
        anchorsToEnd?: boolean;
        contentRise?: number;
        scrollToEndLabel?: string;
      };
    };
  }
}

const NativeKeyboardInset = registerView("KeyboardInsetView", () => new KeyboardInsetView(), {
  ...viewPropsSetters,
  anchorsToEnd: (view, value) => {
    view.anchorsToEnd = value ?? false;
  },
  contentRise: (view, value) => {
    view.contentRise = value ?? 0;
  },
  scrollToEndLabel: (view, value) => {
    view.scrollToEndLabel = value ?? "";
  },
});

/**
 * Keeps a screen clear of the keyboard natively: its last child rides the keyboard and the first
 * scroll view inside it gains the overlap as inset. Children lay out for the keyboard-hidden state.
 */
export function KeyboardInset(props: ComponentProps<typeof NativeKeyboardInset>) {
  const m = useMessages();
  return (
    <NativeKeyboardInset
      {...props}
      scrollToEndLabel={props.scrollToEndLabel ?? m(msg("Scroll to end"))}
    />
  );
}
