import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";

const QuitHint = Schema.Literals(["hold", "double-click"]);
type QuitHint = typeof QuitHint.Type;

const Message = UiSchema.TaggedEnum({ ChangedQuitHint: { hint: Schema.NullOr(QuitHint) } });

const HOLD_HINT_LINGER_MS = 1200;

const quitHints = Stream.unwrap(
  Effect.map(DesktopShell.DesktopShell, (shell) =>
    Stream.suspend(() => {
      let pressed: QuitHint = "hold";
      return shell.quitShortcutHints.pipe(
        Stream.switchMap((hint) => {
          if (hint.state === "down") {
            pressed = hint.mode;
            return Stream.make(hint.mode);
          }
          return pressed === "double-click"
            ? Stream.make(null)
            : Stream.fromEffect(Effect.as(Effect.sleep(HOLD_HINT_LINGER_MS), null));
        }),
        Stream.map((hint) => Message.ChangedQuitHint({ hint })),
      );
    }),
  ),
);

/**
 * Dialogs and menus here sit in the browser's top layer, which paints over any z-index, so the
 * quit hint joins it as it appears, above whatever popup was already open (apps/web's z-[150]).
 */
const RaiseToTopLayer = Mount.make("RaiseToTopLayer", { args: {} }, (node: HTMLElement) =>
  Effect.sync(() => {
    if ("showPopover" in node) {
      node.popover = "manual";
      node.showPopover();
    }
    return Component.noop;
  }),
);

/**
 * apps/web's QuitHoldOverlay: the hint while ⌘Q is held, so a stray press doesn't quit. Each
 * desktop window shows it, pop-outs included, since the shortcut reaches whichever has focus.
 */
export const QuitHoldOverlay = Html.component({
  name: "QuitHoldOverlay",
  props: Schema.Struct({}),
  model: Schema.NullOr(QuitHint),
  message: Message,
  reads: { i18n: I18n },
}).make({
  init: () => null,
  update: { ChangedQuitHint: ($, { hint }) => $.set(hint) },
  subscriptions: () => [Subscription.make("quit-hint", quitHints)],
  view: (h, hint) => {
    if (hint === null) return h.div.class("contents");
    const m = messagesFor(h.reads.i18n.locale);
    const shortcut = isMacPlatform(navigator.platform) ? "⌘Q" : "Ctrl+Q";
    return (
      h.div
        .attr("role", "status")
        // Resets the popover's own box (margin, border, background, centred inset).
        .class(
          "pointer-events-none fixed inset-x-0 top-[22%] bottom-auto z-[150] m-0 flex h-fit w-auto justify-center overflow-visible border-0 bg-transparent p-0",
        )
        .onMount(RaiseToTopLayer({}))
        .children(
          h.div
            .class(
              "rounded-full bg-foreground/95 px-8 py-4 text-2xl font-bold text-background shadow-xl",
            )
            .children(
              hint === "hold"
                ? m(msg`Hold ${{ shortcut }} or press twice to quit`)
                : m(msg`Press ${{ shortcut }} again to quit`),
            ),
        )
    );
  },
});
