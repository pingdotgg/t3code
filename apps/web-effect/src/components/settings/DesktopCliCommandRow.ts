import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DesktopCliCommandStateSchema, type DesktopCliCommandState } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { Button, Settings } from "../../ui/index.ts";
import * as Toast from "../../ui/Toast.ts";

// Port of apps/web's CliCommandSettingsRow: install, remove or put the desktop app's `t3`
// command on PATH. Render it only in the desktop app.

const CliAction = Schema.Literals(["install", "uninstall", "addToPath"]);
type CliAction = typeof CliAction.Type;

const FAILURE_TITLES = {
  install: msg("Could not install t3"),
  uninstall: msg("Could not remove t3"),
  addToPath: msg("Could not add t3 to PATH"),
} as const;

const DesktopCliCommandRowMessage = UiSchema.TaggedEnum({
  ReceivedCliState: { state: DesktopCliCommandStateSchema },
  PressedCliAction: { action: CliAction },
  SucceededRunCliAction: { state: DesktopCliCommandStateSchema },
  FailedRunCliAction: { action: CliAction, error: Schema.String },
});

class RunCliAction extends Command.Service<RunCliAction>()("desktop-cli/RunCliAction", {
  args: { action: CliAction, locale: Schema.String },
  success: DesktopCliCommandRowMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ action, locale }) =>
        host.cliCommand[action].pipe(
          Effect.match({
            onSuccess: (state) => DesktopCliCommandRowMessage.SucceededRunCliAction({ state }),
            onFailure: (error) =>
              DesktopCliCommandRowMessage.FailedRunCliAction({
                action,
                error:
                  (error._tag === "DesktopHostCallError"
                    ? thrownErrorMessage(error.cause, messagesFor(locale))
                    : null) ?? messagesFor(locale)(msg("Something went wrong.")),
              }),
          }),
        );
    }),
  );
}

function describe(state: DesktopCliCommandState, m: M): string {
  const path = state.installedPath;
  if (state.shadowedBy) {
    return m(
      msg`Another t3 at ${{ path: state.shadowedBy }} runs first in a new terminal. Remove it to use T3 Code's.`,
    );
  }
  // apps/web: in WSL-only mode the command installs inside the distro.
  const distro = state.wslDistro;
  if (distro !== undefined) {
    if (path === null) {
      return m(msg`Run T3 Code's CLI as \`t3\` from any terminal in WSL (${{ distro }}).`);
    }
    return state.onPath
      ? m(msg`Installed in WSL (${{ distro }}) at ${{ path }}. Open a new WSL terminal to use it.`)
      : m(
          msg`Installed in WSL (${{ distro }}) at ${{ path }}, which is not on your PATH yet. Add its folder to your PATH to run \`t3\`.`,
        );
  }
  if (path === null) return m(msg("Run T3 Code's CLI as `t3` from any terminal."));
  if (state.onPath) return m(msg`Installed at ${{ path }}. Open a new terminal to use it.`);
  if (state.pathSetup?.added) {
    return m(
      msg`Installed at ${{ path }} and added to PATH in ${{ file: state.pathSetup.file }}. Open a new terminal to use it.`,
    );
  }
  return state.pathSetup
    ? m(msg`Installed at ${{ path }}, which is not on your PATH yet.`)
    : m(
        msg`Installed at ${{ path }}, which is not on your PATH yet. Add its folder to your PATH to run \`t3\`.`,
      );
}

export const DesktopCliCommandRow = Html.component({
  name: "DesktopCliCommandRow",
  model: Schema.Struct({
    state: Schema.NullOr(DesktopCliCommandStateSchema),
    busy: Schema.Boolean,
  }),
  message: DesktopCliCommandRowMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ state: null, busy: false }),
    subscriptions: () => [
      Subscription.make(
        "desktop-cli-state",
        Stream.unwrap(
          Effect.map(Effect.service(DesktopHost.DesktopHost), (host) =>
            Stream.fromEffect(host.cliCommand.getState).pipe(
              Stream.catch(() => Stream.empty),
              Stream.map((state) => DesktopCliCommandRowMessage.ReceivedCliState({ state })),
            ),
          ),
        ),
      ),
    ],
    update: {
      ReceivedCliState: ($, { state }) => $.evolve({ state }),
      PressedCliAction: ($, { action }) =>
        $.model.busy
          ? $.model
          : $.evolve({ busy: true }).run(
              RunCliAction.make({ action, locale: $.reads.i18n.locale }),
            ),
      SucceededRunCliAction: ($, { state }) => $.evolve({ state, busy: false }),
      FailedRunCliAction: ($, { action, error }) =>
        $.evolve({ busy: false }).send(
          Toast.Owner,
          Toast.add({
            id: "desktop-cli-command",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(FAILURE_TITLES[action]),
            description: error,
          }),
        ),
    },
    view: (h, { state, busy }) => {
      if (!state?.supported) return h.div.class("hidden");
      const m = messagesFor(h.reads.i18n.locale);
      const installed = state.installedPath !== null;
      return Settings.Row(h, {
        id: "cli-command",
        title: m(msg("t3 command")),
        description: describe(state, m),
        control: h.div.class("flex gap-2").children(
          state.pathSetup && !state.pathSetup.added
            ? Button(h, {
                size: "sm",
                variant: "outline",
                disabled: busy,
                onPress: DesktopCliCommandRowMessage.PressedCliAction({ action: "addToPath" }),
              }).children(m(msg("Add to PATH")))
            : null,
          Button(h, {
            size: "sm",
            variant: "outline",
            disabled: busy || (!installed && Boolean(state.shadowedBy)),
            onPress: DesktopCliCommandRowMessage.PressedCliAction({
              action: installed ? "uninstall" : "install",
            }),
          }).children(
            installed
              ? m(msg({ context: "verb, uninstalls the t3 command" })`Remove`)
              : m(msg({ context: "verb, installs the t3 command" })`Install`),
          ),
        ),
      });
    },
  })
  .pipe(Component.provide([RunCliAction.layer]));
