import { UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import * as Schema from "effect/Schema";

import { APP_SHORTCUT_COMMANDS, resolveHandledCommand } from "../../lib/keybindings.ts";
import { isShortcutBlockedByOpenLayer } from "../composer/promptEditor/typeToFocus.ts";

export const KeybindingListenerProps = Schema.Struct({
  /** Commands the host handles; defaults to `APP_SHORTCUT_COMMANDS`. Others keep their browser default. */
  handles: Schema.optional(Schema.Array(Schema.String)),
  /** Turns the listener off, such as while a modal owns the keyboard. */
  disabled: Schema.optional(Schema.Boolean),
  terminalFocus: Schema.optional(Schema.Boolean),
  terminalOpen: Schema.optional(Schema.Boolean),
  usagePageOpen: Schema.optional(Schema.Boolean),
  rightPanelOpen: Schema.optional(Schema.Boolean),
});
export type KeybindingListenerProps = typeof KeybindingListenerProps.Type;

export const KeybindingListenerMessage = UiSchema.TaggedEnum({
  PressedShortcut: { command: Schema.String },
});
export type KeybindingListenerMessage = typeof KeybindingListenerMessage.Type;

export const KeybindingListenerEvents = UiSchema.TaggedEnum({
  PressedShortcut: { command: Schema.String },
});
export type KeybindingListenerEvents = typeof KeybindingListenerEvents.Type;

/**
 * Listens on the document for the default keymap and reports each command it
 * resolves. Renders nothing; the host maps `PressedShortcut` to its own messages.
 */
export const KeybindingListener = Html.component({
  name: "KeybindingListener",
  props: KeybindingListenerProps,
  model: Schema.Struct({}),
  message: KeybindingListenerMessage,
  events: KeybindingListenerEvents,
}).make({
  init: () => ({}),
  update: {
    PressedShortcut: ($, { command }) =>
      $.emit(KeybindingListenerEvents.PressedShortcut({ command })),
  },
  subscriptions: ({ props }) => {
    if (props.disabled === true) return [];
    const handled = new Set(props.handles ?? APP_SHORTCUT_COMMANDS);
    return [
      HtmlSubscription.onDocument(
        "keydown",
        (press) => {
          if (press.defaultPrevented || press.composing || press.repeat) return undefined;
          const command = resolveHandledCommand(press, handled, {
            context: {
              // Unset, focus decides, as apps/web's readFocusContext.
              ...(props.terminalFocus === undefined ? {} : { terminalFocus: props.terminalFocus }),
              terminalOpen: props.terminalOpen === true,
              usagePageOpen: props.usagePageOpen === true,
              rightPanelOpen: props.rightPanelOpen === true,
            },
          });
          return command === null || isShortcutBlockedByOpenLayer(command)
            ? undefined
            : KeybindingListenerMessage.PressedShortcut({ command });
        },
        { preventDefault: true },
      ),
    ];
  },
  view: (h) => h.span.class("hidden").attr("aria-hidden", "true"),
});
