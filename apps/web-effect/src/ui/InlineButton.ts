import type { Html } from "@effect/ui/html";
import { Button as KitButton } from "@effect/ui-kit";

import { withBaseClass } from "./internal.ts";

// apps/web's `InlineButton` (components/ui/button.tsx): text in a sentence that acts, underlined
// on hover. `picker` is the trigger of an inline menu or select.

export type InlineButtonTone = "default" | "muted" | "destructive" | "picker";

const BASE =
  "inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium underline-offset-2 [text-align:var(--inline-button-text-align,center)] [white-space:var(--inline-button-white-space,nowrap)] hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64";

const TONES: Record<InlineButtonTone, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground hover:text-foreground",
  destructive: "text-destructive/80 hover:text-destructive",
  picker: "gap-1 text-foreground decoration-from-font underline-offset-4 data-popup-open:underline",
};

export const inlineButtonClass = (
  options: {
    readonly tone?: InlineButtonTone | undefined;
    readonly touchTarget?: "padded" | undefined;
  } = {},
) =>
  `${BASE} ${TONES[options.tone ?? "default"]}${options.touchTarget === "padded" ? " pointer-coarse:min-h-11 pointer-coarse:px-1.5" : ""}`;

export const InlineButton = <M>(
  h: Html.H<M>,
  options: {
    readonly tone?: InlineButtonTone | undefined;
    readonly touchTarget?: "padded" | undefined;
    readonly onPress?: M | undefined;
    readonly disabled?: boolean | undefined;
    readonly element?: Html.H<M>["button"] | undefined;
  } = {},
) =>
  KitButton(h, {
    element: withBaseClass(
      (options.element ?? h.button).attr("data-slot", "inline-button"),
      inlineButtonClass(options),
    ),
    props: { disabled: options.disabled },
    onPress: options.onPress,
  });
