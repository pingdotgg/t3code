import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { Icons } from "../components/Icons.ts";
import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  BUTTON_SIZES,
  BUTTON_VARIANTS,
  Button,
  type ButtonSize,
  type ButtonVariant,
} from "./Button.ts";
import * as Tooltip from "./Tooltip.ts";
import { focusedClipboard } from "../lib/ownerWindow.ts";

const COPIED_FOR = "1500 millis";

// Lucide's `copy` glyph, drawn as a mask like components/Icons.ts (which has no copy icon).
const COPY_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><rect x='8' y='8' width='14' height='14' rx='2'/><path d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/></svg>",
)}")`;

const CopyIcon = <M>(h: Html.H<M>) =>
  h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      `width:12px;height:12px;background-color:currentColor;mask:${COPY_MASK} center/contain no-repeat;-webkit-mask:${COPY_MASK} center/contain no-repeat`,
    )
    .class("inline-block shrink-0");

const CopyButtonProps = Schema.Struct({
  text: Schema.String,
  label: Schema.optional(Schema.String),
  tooltip: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.Literals(BUTTON_VARIANTS)),
  size: Schema.optional(Schema.Literals(BUTTON_SIZES)),
  iconOnly: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
});

export const CopyButtonMessage = UiSchema.TaggedEnum({
  PressedCopy: {},
  SucceededCopyText: {},
  FailedCopyText: { message: Schema.String },
  CompletedWaitBeforeReset: {},
});

export const CopyButtonEvents = UiSchema.TaggedEnum({
  FailedCopy: { message: Schema.String },
  Copied: {},
});

// `switch`: a press replaces a copy still running, so only the latest result arrives.
export const CopyText = Command.make(
  "CopyText",
  { args: { text: Schema.String }, mode: "switch" },
  ({ text }) =>
    Effect.tryPromise({
      try: () => focusedClipboard().writeText(text),
      catch: (cause) => (cause instanceof Error ? cause.message : "Clipboard unavailable"),
    }).pipe(
      Effect.match({
        onSuccess: () => CopyButtonMessage.SucceededCopyText(),
        onFailure: (message) => CopyButtonMessage.FailedCopyText({ message }),
      }),
    ),
);

export const WaitBeforeReset = Command.make("WaitBeforeReset", { args: {}, mode: "switch" }, () =>
  Effect.as(Effect.sleep(COPIED_FOR), CopyButtonMessage.CompletedWaitBeforeReset()),
);

/** Copies `text` and shows a check and "Copied" briefly; each copy restarts the timer. */
export const CopyButtonComponent = Html.component({
  name: "CopyButton",
  props: CopyButtonProps,
  model: Schema.Struct({ copied: Schema.Boolean }),
  message: CopyButtonMessage,
  events: CopyButtonEvents,
  // Optional: wrapper slots (a settings row's title) are typed without requirements, and a required owner read is one.
  reads: { i18n: { provider: I18n, optional: true } },
  restore: false,
}).make({
  init: () => ({ copied: false }),
  update: {
    // A pending reset would flip a repeated copy back before its own result arrives.
    PressedCopy: ($) =>
      $.run(Command.interrupt(WaitBeforeReset), CopyText.make({ text: $.props.text })),
    SucceededCopyText: ($) =>
      $.evolve({ copied: true }).run(WaitBeforeReset.make({})).emit(CopyButtonEvents.Copied()),
    FailedCopyText: ($, { message }) =>
      $.evolve({ copied: false }).emit(CopyButtonEvents.FailedCopy({ message })),
    CompletedWaitBeforeReset: ($) => $.evolve({ copied: false }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const label = h.props.label ?? m(msg("Copy"));
    const copiedText = m(msg("Copied"));
    const button = (element?: ReturnType<Tooltip.TriggerPart>) =>
      Button(h, {
        variant: h.props.variant ?? "ghost-muted",
        size: h.props.size ?? (h.props.iconOnly ? "icon-xs" : "xs"),
        onPress: CopyButtonMessage.PressedCopy(),
        disabled: h.props.disabled,
        element,
      })
        .attr("data-slot", "copy-button")
        .attr("data-copied", model.copied ? "" : undefined)
        .attr("aria-label", h.props.iconOnly ? label : undefined)
        .children(
          model.copied
            ? h.span.class("inline-flex text-success-foreground").children(Icons.check(h, 12))
            : CopyIcon(h),
          h.props.iconOnly ? null : h.span.children(model.copied ? copiedText : label),
          h.props.iconOnly && model.copied
            ? h.span.attr("role", "status").class("sr-only").children(copiedText)
            : null,
        );
    // apps/web puts a tooltip on icon-only copy buttons; a labelled one already says what it does.
    return h.props.iconOnly || h.props.tooltip !== undefined
      ? Tooltip.Trigger(h, {
          key: "copy",
          label: model.copied ? copiedText : (h.props.tooltip ?? label),
          render: (trigger) => button(trigger(h.button)),
        })
      : button();
  },
});

/**
 * A button that copies `text` to the clipboard. `onFailed` hears a refused copy, for a toast.
 * The accessible name is `label` ("Copy" by default) and stays put; "Copied" is announced.
 */
export const CopyButton = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly text: string;
    readonly label?: string | undefined;
    /** The tooltip, when it should say more than `label` (shown for icon-only buttons). */
    readonly tooltip?: string | undefined;
    readonly variant?: ButtonVariant | undefined;
    readonly size?: ButtonSize | undefined;
    readonly iconOnly?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly onFailed?: ((message: string) => M | undefined) | undefined;
    /** Hears a copy that reached the clipboard. */
    readonly onCopied?: M | undefined;
  },
) => {
  const { onFailed, onCopied } = options;
  return CopyButtonComponent(h, {
    key: options.key,
    props: {
      text: options.text,
      label: options.label,
      tooltip: options.tooltip,
      variant: options.variant,
      size: options.size,
      iconOnly: options.iconOnly,
      disabled: options.disabled,
    },
    onEmit: (event) => (event._tag === "Copied" ? onCopied : onFailed?.(event.message)),
  });
};
