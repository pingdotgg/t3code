import {
  KEYBINDING_ISSUES_TOAST_LIMIT,
  keybindingIssueKeys,
  keybindingIssueReason,
  keybindingIssuesToastDecision,
} from "@t3tools/client-runtime/keybinding-issues";
import { EditorId } from "@t3tools/contracts/editor";
import { ServerConfigIssue } from "@t3tools/contracts/server";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's KeybindingsUpdateToast: when the primary server rejects keybindings it did not
// reject in the last config, a warning lists them; it closes once they are all fixed. App draws
// its buttons and handles them.

export const KEYBINDING_ISSUES_TOAST_ID = "keybindings-issues";

export const KeybindingIssuesToastChoice = Schema.Literals(["open", "settings"]);
export type KeybindingIssuesToastChoice = typeof KeybindingIssuesToastChoice.Type;

/** apps/web's KeybindingsConfigWarning lines: up to three issues, then how many more. */
const issueItems = (m: M, issues: ReadonlyArray<ServerConfigIssue>) => {
  const items: Array<Toast.ToastItemLine> = issues
    .slice(0, KEYBINDING_ISSUES_TOAST_LIMIT)
    .map((issue) => {
      const text = m(keybindingIssueReason(issue));
      if (issue.kind === "keybindings.malformed-config") return { text };
      const key = issue.entry?.key;
      return {
        label: issue.entry?.command ?? m(msg`Entry ${{ position: issue.index + 1 }}`),
        ...(key === undefined ? {} : { shortcut: key }),
        text,
      };
    });
  const hidden = issues.length - KEYBINDING_ISSUES_TOAST_LIMIT;
  return hidden > 0 ? [...items, { text: m(msg`${{ count: hidden }} more`) }] : items;
};

/** App's toast buttons: Open keybindings.json, then the primary Show in Settings. */
export const keybindingIssuesToastActions = <Msg>(
  m: M,
  canOpen: boolean,
  choose: (choice: KeybindingIssuesToastChoice) => Msg,
): ReadonlyArray<Toast.ToastAction<Msg>> => [
  {
    label: m(msg("Open keybindings.json")),
    onPress: choose("open"),
    ...(canOpen ? {} : { disabled: true }),
  },
  { label: m(msg("Show in Settings")), onPress: choose("settings") },
];

/** Opens the primary server's keybindings file in the preferred editor, or says why not. */
export class OpenKeybindingsFile extends Command.Service<OpenKeybindingsFile>()(
  "t3/KeybindingIssuesToast/OpenFile",
  {
    args: { path: Schema.String, editors: Schema.Array(EditorId) },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      const toasts = yield* Toast.ToastForwarding;
      return ({ path, editors }) =>
        SettingsCoreApi.preferredEditor(editors).pipe(
          Effect.flatMap((editor) =>
            editor === null
              ? Effect.fail(msg("Unknown error opening file."))
              : api
                  .openInEditor({ path, editor })
                  .pipe(Effect.mapError(SettingsCoreApi.coreErrorText)),
          ),
          Effect.catch((message) =>
            toasts.post(
              Toast.add({
                id: "keybindings-open-file-error",
                variant: "error",
                title: msg("Unable to open keybindings file"),
                description: message,
              }),
            ),
          ),
          Effect.as(Component.noop),
        );
    }),
  );
}

/** Show in Settings closes the warning, as apps/web's. */
export class CloseKeybindingIssuesToast extends Command.Service<CloseKeybindingIssuesToast>()(
  "t3/KeybindingIssuesToast/Close",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Toast.ToastForwarding,
      (toasts) => () =>
        Effect.as(toasts.post(Toast.closeScoped(KEYBINDING_ISSUES_TOAST_ID)), Component.noop),
    ),
  );
}

const Message = UiSchema.TaggedEnum({
  ReceivedIssues: { issues: Schema.Array(ServerConfigIssue) },
});

export const KeybindingIssuesToast = Html.component({
  name: "KeybindingIssuesToast",
  model: Schema.Struct({
    /** The issues the last config carried, as client-runtime keys them. */
    known: Schema.Array(Schema.String),
  }),
  message: Message,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ known: [] }),
  update: {
    ReceivedIssues: ($, { issues }) => {
      const decision = keybindingIssuesToastDecision($.model.known, issues);
      const next = $.evolve({ known: keybindingIssueKeys(issues) });
      if (decision === null) return next;
      if (decision._tag === "Close")
        return next.send(Toast.ScopedOwner, Toast.closeScoped(KEYBINDING_ISSUES_TOAST_ID));
      const m = messagesFor($.reads.i18n.locale);
      // On every page, with no timer of its own: apps/web closes it once it has been seen, with
      // the page visible and focused, for 15 seconds.
      return next.send(
        Toast.ScopedOwner,
        Toast.addScoped(null, {
          id: KEYBINDING_ISSUES_TOAST_ID,
          variant: "warning",
          timeout: 0,
          dismissAfterVisibleMs: 15_000,
          title: decision.issues.some((issue) => issue.kind === "keybindings.malformed-config")
            ? m(msg("Couldn’t read your keybindings"))
            : m(msg("Some keybindings were ignored")),
          items: issueItems(m, decision.issues),
        }),
      );
    },
  },
  subscriptions: () => [
    Subscription.make(
      "keybinding-issues",
      Stream.unwrap(
        Effect.map(Effect.service(ServerConfig.ServerConfig), (server) =>
          server.config.pipe(
            // Only a keybindings reload or a new snapshot replaces the issues.
            ServerConfig.selectConfig(["issues"], (config) => config.issues),
            Stream.map((issues) => Message.ReceivedIssues({ issues })),
          ),
        ),
      ),
    ),
  ],
  view: (h) => h.span.class("hidden"),
});
