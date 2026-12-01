import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { ThreadId } from "@t3tools/contracts";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, Dialog, Input } from "../../ui/index.ts";

/** apps/web buildProposedPlanMarkdownFilename. */
export function planFileName(markdown: string): string {
  const slug = (proposedPlanTitle(markdown) ?? "plan")
    .toLowerCase()
    .replace(/[`'".,!?()[\]{}]+/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "plan"}.md`;
}

// The error slot's marker for a blank path; the view words it in the reader's language.
const EMPTY_PATH = "\u0000empty";

const SavePlanMessage = UiSchema.TaggedEnum({
  PressedSave: {},
  UpdatedPath: { value: Schema.String },
  SubmittedPath: {},
  Saved: { path: Schema.String },
  Failed: { message: Schema.String },
  Closed: {},
  ElapsedSavedNotice: {},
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
            onSuccess: () => SavePlanMessage.Saved({ path: input.relativePath }),
            onFailure: (error) =>
              SavePlanMessage.Failed({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

const WaitBeforeNoticeReset = Command.make("t3/thread/WaitSavedPlanNotice", { args: {} }, () =>
  Effect.sleep("2500 millis").pipe(Effect.as(SavePlanMessage.ElapsedSavedNotice())),
);

/** apps/web ProposedPlanCard's "Save to workspace": the plan written to a workspace path. */
export const SavePlanToWorkspace = Html.component({
  name: "SavePlanToWorkspace",
  props: Schema.Struct({ markdown: Schema.String, threadId: ThreadId, cwd: Schema.String }),
  model: Schema.Struct({
    open: Schema.Boolean,
    path: Schema.String,
    lastPath: Schema.String,
    saving: Schema.Boolean,
    error: Schema.String,
    saved: Schema.NullOr(Schema.String),
  }),
  message: SavePlanMessage,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({ open: false, path: "", lastPath: "", saving: false, error: "", saved: null }),
    update: {
      PressedSave: ($) =>
        $.evolve({
          open: () => true,
          error: () => "",
          path: () => $.model.lastPath || planFileName($.props.markdown),
        }),
      UpdatedPath: ($, { value }) => $.evolve({ path: () => value }),
      SubmittedPath: ($) => {
        const relativePath = $.model.path.trim();
        if ($.model.saving) return $;
        if (relativePath.length === 0) {
          return $.evolve({ error: () => EMPTY_PATH });
        }
        return $.evolve({ saving: () => true, error: () => "", lastPath: () => relativePath }).run(
          WritePlan.make({
            threadId: $.props.threadId,
            cwd: $.props.cwd,
            relativePath,
            contents: `${$.props.markdown.trimEnd()}\n`,
          }),
        );
      },
      Saved: ($, { path }) =>
        $.evolve({ saving: () => false, open: () => false, saved: () => path }).run(
          WaitBeforeNoticeReset.make({}),
        ),
      Failed: ($, { message }) => $.evolve({ saving: () => false, error: () => message }),
      Closed: ($) => ($.model.saving ? $ : $.evolve({ open: () => false })),
      ElapsedSavedNotice: ($) => $.evolve({ saved: () => null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const { cwd, markdown } = h.props;
      const label = m(msg("Save to workspace"));
      return h.span.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "micro",
          disabled: cwd.length === 0 || model.saving,
          onPress: SavePlanMessage.PressedSave(),
        })
          .attr("aria-label", label)
          .attr("title", cwd.length === 0 ? m(msg("Workspace path is unavailable")) : label)
          .children(label),
        model.saved !== null &&
          h.span
            .attr("role", "status")
            .class("text-[11px] text-muted-foreground")
            .children(m(msg("Plan saved to workspace")), " · ", model.saved),
        model.open &&
          Dialog.Root(h, {
            key: "save-plan",
            props: { open: true },
            onEmit: Dialog.events(h, { onClose: () => SavePlanMessage.Closed() }),
            view: (dialog) =>
              Dialog.Content(h, dialog, {
                size: "default",
                children: [
                  h.form
                    .on("submit", () => SavePlanMessage.SubmittedPath(), { preventDefault: true })
                    .children(
                      Dialog.Header(h).children(
                        Dialog.Title(h, dialog).children(m(msg("Save plan to workspace"))),
                        Dialog.Description(h, dialog).children(
                          m(msg("Enter a path relative to {path}.", { path: cwd })),
                        ),
                      ),
                      Dialog.Panel(h).children(
                        h.label.class("grid gap-1.5").children(
                          h.span
                            .class("text-xs font-medium text-foreground")
                            .children(m(msg("Workspace path"))),
                          Input(h, {
                            value: model.path,
                            disabled: model.saving,
                            onUpdate: (value) => SavePlanMessage.UpdatedPath({ value }),
                          }).attr("placeholder", planFileName(markdown)),
                        ),
                        model.error &&
                          h.p
                            .attr("role", "alert")
                            .class("mt-3 text-sm text-destructive-foreground")
                            .children(
                              model.error === EMPTY_PATH
                                ? m(msg("Enter a workspace path"))
                                : [m(msg("Could not save plan")), ": ", model.error],
                            ),
                      ),
                      Dialog.Footer(h).children(
                        Button(h, {
                          variant: "outline",
                          size: "sm",
                          disabled: model.saving,
                          onPress: SavePlanMessage.Closed(),
                        }).children(m(msg("Cancel"))),
                        Button(h, { size: "sm", type: "submit", disabled: model.saving }).children(
                          model.saving ? m(msg("Saving...")) : m(msg("Save")),
                        ),
                      ),
                    ),
                ],
              }),
          }),
      );
    },
  })
  .pipe(Component.provide(WritePlan.layer));
