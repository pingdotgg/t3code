import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { proposedPlanFileName } from "@t3tools/shared/proposedPlanText";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, Dialog, Input } from "../../ui/index.ts";
import * as Toast from "../../ui/Toast.ts";
import { planExportMarkdown } from "./proposedPlan.ts";

const SavePlanMessage = UiSchema.TaggedEnum({
  UpdatedPath: { value: Schema.String },
  SubmittedPath: {},
  SucceededWritePlan: { path: Schema.String },
  FailedWritePlan: { message: Schema.String },
  DismissedDialog: {},
});

export const SavePlanEvents = UiSchema.TaggedEnum({
  /** The dialog closed; `lastPath` is the path last submitted, which the next opening starts at. */
  Closed: { lastPath: Schema.String },
});

class WritePlan extends Command.Service<WritePlan>()("t3/thread/WritePlan", {
  args: {
    threadId: ThreadId,
    cwd: Schema.String,
    relativePath: Schema.String,
    contents: Schema.String,
  },
  success: SavePlanMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (input) =>
        api.writeProjectFile(input).pipe(
          Effect.match({
            onSuccess: () => SavePlanMessage.SucceededWritePlan({ path: input.relativePath }),
            onFailure: (error) =>
              SavePlanMessage.FailedWritePlan({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * apps/web ProposedPlanCard's "Save to workspace" dialog, mounted while it shows: the plan written
 * to a path relative to the workspace. The outcome is a toast, as apps/web's.
 */
export const SavePlanToWorkspace = Html.component({
  name: "SavePlanToWorkspace",
  props: Schema.Struct({
    markdown: Schema.String,
    threadId: ThreadId,
    cwd: Schema.String,
    initialPath: Schema.String,
  }),
  model: Schema.Struct({ path: Schema.String, lastPath: Schema.String, saving: Schema.Boolean }),
  message: SavePlanMessage,
  events: SavePlanEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ({ props }) => ({
      path: props.initialPath || proposedPlanFileName(props.markdown),
      lastPath: props.initialPath,
      saving: false,
    }),
    update: {
      UpdatedPath: ($, { value }) => $.evolve({ path: value }),
      SubmittedPath: ($) => {
        const m = messagesFor($.reads.i18n.locale);
        const relativePath = $.model.path.trim();
        if ($.model.saving) return $;
        if (relativePath.length === 0) {
          return $.send(
            Toast.Owner,
            Toast.add({
              id: "save-plan",
              variant: "warning",
              title: m(msg("Enter a workspace path")),
            }),
          );
        }
        return $.evolve({ lastPath: $.model.path, saving: true }).run(
          WritePlan.make({
            threadId: $.props.threadId,
            cwd: $.props.cwd,
            relativePath,
            contents: planExportMarkdown($.props.markdown),
          }),
        );
      },
      SucceededWritePlan: ($, { path }) =>
        $.evolve({ saving: false })
          .send(
            Toast.Owner,
            Toast.add({
              id: "save-plan",
              variant: "success",
              title: messagesFor($.reads.i18n.locale)(msg("Plan saved to workspace")),
              description: path,
            }),
          )
          .emit(SavePlanEvents.Closed({ lastPath: $.model.lastPath })),
      FailedWritePlan: ($, { message }) =>
        $.evolve({ saving: false }).send(
          Toast.Owner,
          Toast.add({
            id: "save-plan",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not save plan")),
            description: message,
          }),
        ),
      DismissedDialog: ($) =>
        $.model.saving ? $ : $.emit(SavePlanEvents.Closed({ lastPath: $.model.lastPath })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { cwd, markdown } = h.props;
      const saving = model.saving;
      return Dialog.Root(h, {
        key: "save-plan",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => SavePlanMessage.DismissedDialog() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "xl",
            children: [
              h.form
                .class("flex min-h-0 flex-col")
                .on("submit", () => SavePlanMessage.SubmittedPath(), { preventDefault: true })
                .children(
                  Dialog.Header(h).children(
                    Dialog.Title(h, dialog).children(m(msg("Save plan to workspace"))),
                    Dialog.Description(h, dialog).children(
                      m(msg`Enter a path relative to ${{ path: cwd }}.`),
                    ),
                  ),
                  Dialog.Panel(h).children(
                    h.label.class("grid gap-1.5").children(
                      h.span
                        .class("text-xs font-medium text-foreground")
                        .children(m(msg("Workspace path"))),
                      Input(h, {
                        value: model.path,
                        disabled: saving,
                        onUpdate: (value) => SavePlanMessage.UpdatedPath({ value }),
                      })
                        .attr("placeholder", proposedPlanFileName(markdown))
                        .attr("spellcheck", "false"),
                    ),
                  ),
                  Dialog.Footer(h).children(
                    Button(h, {
                      variant: "outline",
                      size: "sm",
                      disabled: saving,
                      onPress: SavePlanMessage.DismissedDialog(),
                    }).children(m(msg("Cancel"))),
                    Button(h, { size: "sm", type: "submit", disabled: saving }).children(
                      saving ? m(msg("Saving...")) : m(msg("Save")),
                    ),
                  ),
                ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide(WritePlan.layer));
