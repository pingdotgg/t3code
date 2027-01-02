import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, select } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { resolveShortcutCommand } from "../../lib/keybindings.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's `appearance.cycle`: System, then Light, then Dark, and a short toast naming the
// new mode. It lives under the toast provider, which App draws, so it can post that toast.

const AppearanceMode = Schema.Literals(["system", "light", "dark"]);
const CYCLE = AppearanceMode.literals;

export const AppearanceShortcutMessage = UiSchema.TaggedEnum({
  PressedCycleAppearance: {},
  CycledAppearance: { mode: AppearanceMode },
});

class CycleAppearance extends Command.Service<CycleAppearance>()("t3/CycleAppearance", {
  args: {},
  success: AppearanceShortcutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return () =>
        Effect.gen(function* () {
          const state = yield* Stream.runHead(api.themeState);
          const current = Option.match(state, {
            onNone: () => -1,
            onSome: (theme) => CYCLE.indexOf(theme.appearanceMode),
          });
          const mode = CYCLE[(current + 1) % CYCLE.length] ?? "system";
          yield* api.updateThemeState({ appearanceMode: mode });
          return AppearanceShortcutMessage.CycledAppearance({ mode });
        });
    }),
  );
}

export const AppearanceShortcut = Html.component({
  name: "AppearanceShortcut",
  props: Schema.Struct({ keybindings: ResolvedKeybindingsConfig }),
  model: Schema.Struct({}),
  message: AppearanceShortcutMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({}),
    update: {
      PressedCycleAppearance: ($) => $.run(CycleAppearance.make({})),
      CycledAppearance: ($, { mode }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "appearance-cycle",
            title: messagesFor($.reads.i18n.locale)(
              msg`${select(
                { mode },
                {
                  system: "Appearance: System",
                  light: "Appearance: Light",
                  other: "Appearance: Dark",
                },
              )}`,
            ),
            timeout: 1500,
          }),
        ),
    },
    subscriptions: ({ props }) => [
      HtmlSubscription.onDocument(
        "keydown",
        (press) =>
          press.defaultPrevented || press.repeat || press.composing
            ? undefined
            : resolveShortcutCommand(press, { keybindings: props.keybindings, context: {} }) ===
                "appearance.cycle"
              ? AppearanceShortcutMessage.PressedCycleAppearance()
              : undefined,
        { preventDefault: true },
      ),
    ],
    view: (h) => h.div.class("hidden"),
  })
  .pipe(Component.provide(CycleAppearance.layer));
