import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { Badge, Button, Settings } from "../../ui/index.ts";
import { msg } from "gt-i18n";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

// apps/web's ProjectWorktreeLayoutSettings: the `worktreeLayout` commands the project's
// t3.json declares, which run only once approved here for their exact text.

const COMMAND_TITLES: Record<WorktreeLayoutCommand["kind"], string> = {
  create: msg("Create command"),
  remove: msg("Remove command"),
};
const COMMAND_DESCRIPTIONS: Record<WorktreeLayoutCommand["kind"], string> = {
  create: msg("Runs when a worktree thread starts, and when its folder is restored"),
  remove: msg("Runs when a thread's worktree is removed"),
};

export const DataProjectWorktreeLayoutModel = Schema.Struct({
  commands: Schema.NullOr(Schema.Array(WorktreeLayoutCommand)),
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const DataProjectWorktreeLayoutMessage = UiSchema.TaggedEnum({
  SucceededLoadLayoutCommands: { commands: Schema.Array(WorktreeLayoutCommand) },
  FailedLoadLayoutCommands: { message: Schema.String },
  PressedRetry: {},
  PressedApproval: { kind: Schema.Literals(["create", "remove"]), approve: Schema.Boolean },
});
export type DataProjectWorktreeLayoutMessage = typeof DataProjectWorktreeLayoutMessage.Type;

class LoadLayoutCommands extends Command.Service<LoadLayoutCommands>()(
  "settingsData/LoadLayoutCommands",
  {
    args: {
      project: ScopedProjectRef,
      approval: Schema.NullOr(
        Schema.Struct({
          kind: Schema.Literals(["create", "remove"]),
          command: Schema.NullOr(Schema.String),
        }),
      ),
    },
    success: DataProjectWorktreeLayoutMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ project, approval }) =>
        (approval === null
          ? api.layoutCommands(project)
          : api.approveLayoutCommand({ project, ...approval })
        ).pipe(
          Effect.match({
            onSuccess: (commands) =>
              DataProjectWorktreeLayoutMessage.SucceededLoadLayoutCommands({ commands }),
            onFailure: (error) =>
              DataProjectWorktreeLayoutMessage.FailedLoadLayoutCommands({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

export const DataProjectWorktreeLayout = Html.component({
  name: "DataProjectWorktreeLayout",
  props: Schema.Struct({ project: ScopedProjectRef }),
  model: DataProjectWorktreeLayoutModel,
  message: DataProjectWorktreeLayoutMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({ commands: null, saving: false, error: null }).run(
        LoadLayoutCommands.make({ project: $.props.project, approval: null }),
      ),
    update: {
      SucceededLoadLayoutCommands: ($, { commands }) =>
        $.evolve({ commands, saving: false, error: null }),
      FailedLoadLayoutCommands: ($, { message }) =>
        $.evolve({ saving: false, error: messagesFor($.reads.i18n.locale)(message) }),
      PressedRetry: ($) =>
        $.evolve({ error: null }).run(
          LoadLayoutCommands.make({ project: $.props.project, approval: null }),
        ),
      PressedApproval: ($, { kind, approve }) => {
        const command = $.model.commands?.find((entry) => entry.kind === kind);
        if (command === undefined || $.model.saving) return $.model;
        // Approving sends the text on screen, so a file that changed since is not approved unseen.
        return $.evolve({ saving: true }).run(
          LoadLayoutCommands.make({
            project: $.props.project,
            approval: { kind, command: approve ? command.command : null },
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const commands = model.commands;
      if (commands === null && model.error !== null) {
        return Settings.Section(h, {
          title: m(msg("Worktree layout")),
          id: "project-worktree-layout",
          children: [
            Settings.Row(h, {
              title: m(msg("Could not load the worktree layout commands")),
              description: model.error,
              control: Button(h, {
                variant: "outline",
                size: "sm",
                onPress: DataProjectWorktreeLayoutMessage.PressedRetry(),
              }).children(m(msg("Retry"))),
            }),
          ],
        });
      }
      // Most projects declare none, and then there is nothing to show.
      if (commands === null || commands.length === 0) return h.div.class("hidden");
      return Settings.Section(h, {
        title: m(msg("Worktree layout")),
        id: "project-worktree-layout",
        children: [
          Settings.Note(h, { size: "xs" }).children(
            m(
              msg(
                "This project's t3.json sets up worktree threads with its own commands. They run on this environment's machine with your permissions, and only as approved here: a command whose text changes needs approval again.",
              ),
            ),
          ),
          ...commands.map((command) =>
            h.div.key(command.kind).children(
              Settings.Row(h, {
                title: m(COMMAND_TITLES[command.kind]),
                badge: command.approved
                  ? Badge(h, { size: "sm", variant: "success" }).children(m(msg("Approved")))
                  : Badge(h, { size: "sm", variant: "warning" }).children(m(msg("Needs approval"))),
                description: m(COMMAND_DESCRIPTIONS[command.kind]),
                control: Button(h, {
                  variant: command.approved ? "ghost" : "outline",
                  size: "sm",
                  disabled: model.saving,
                  onPress: DataProjectWorktreeLayoutMessage.PressedApproval({
                    kind: command.kind,
                    approve: !command.approved,
                  }),
                })
                  .attr(
                    "aria-label",
                    command.approved
                      ? m(msg`Revoke approval of the ${{ kind: command.kind }} command`)
                      : m(msg`Approve the ${{ kind: command.kind }} command`),
                  )
                  .children(command.approved ? m(msg("Revoke")) : m(msg("Approve"))),
                children: [
                  h.pre
                    .class(
                      "mb-2 max-h-48 overflow-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere",
                    )
                    .children(command.command),
                ],
              }),
            ),
          ),
          model.error
            ? Settings.Note(h, { size: "xs", tone: "warning" })
                .attr("role", "alert")
                .children(model.error)
            : null,
        ],
      });
    },
  })
  .pipe(Component.provide(LoadLayoutCommands.layer));
