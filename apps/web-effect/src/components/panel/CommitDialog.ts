import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { Button, Checkbox, Dialog, Textarea } from "../../ui/index.ts";

/** A changed file in the working tree, as git status lists it. */
export const CommitDialogFile = Schema.Struct({
  path: Schema.String,
  insertions: Schema.Number,
  deletions: Schema.Number,
});
export type CommitDialogFile = typeof CommitDialogFile.Type;

export const CommitDialogProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  /** The folder's name, as apps/web's "Folder" row shows it. */
  folderName: Schema.String,
  /** The checked-out branch; null is a detached HEAD. */
  branch: Schema.NullOr(Schema.String),
  isDefaultBranch: Schema.Boolean,
  files: Schema.Array(CommitDialogFile),
});
export type CommitDialogProps = typeof CommitDialogProps.Type;

const CommitDialogModel = Schema.Struct({
  message: Schema.String,
  editingFiles: Schema.Boolean,
  excluded: Schema.Array(Schema.String),
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type CommitDialogModel = typeof CommitDialogModel.Type;

const CommitDialogMessage = UiSchema.TaggedEnum({
  UpdatedMessage: { value: Schema.String },
  ToggledEditFiles: {},
  ToggledFile: { path: Schema.String },
  ToggledAllFiles: {},
  PressedCommit: { featureBranch: Schema.Boolean },
  PressedCancel: {},
  SucceededCommit: {},
  FailedCommit: { message: Schema.String },
});
type CommitDialogMessage = typeof CommitDialogMessage.Type;

export const CommitDialogEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** The commit ran; the caller refreshes its git status. */
  Committed: {},
});
export type CommitDialogEvents = typeof CommitDialogEvents.Type;

class RunCommit extends Command.Service<RunCommit>()("t3/panel/RunCommit", {
  args: {
    environmentId: EnvironmentId,
    cwd: Schema.String,
    threadId: Schema.NullOr(ThreadId),
    commitMessage: Schema.String,
    featureBranch: Schema.Boolean,
    filePaths: Schema.NullOr(Schema.Array(Schema.String)),
  },
  success: CommitDialogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ environmentId, cwd, threadId, commitMessage, featureBranch, filePaths }) =>
        api
          .runStackedAction({
            environmentId,
            cwd,
            action: "commit",
            ...(commitMessage.length > 0 ? { commitMessage } : {}),
            ...(featureBranch ? { featureBranch } : {}),
            ...(filePaths === null || filePaths.length === 0 ? {} : { filePaths }),
            ...(threadId === null ? {} : { threadId }),
          })
          .pipe(
            Effect.match({
              onSuccess: () => CommitDialogMessage.SucceededCommit(),
              onFailure: (error) =>
                CommitDialogMessage.FailedCommit({
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
    }),
  );
}

/** The files the commit keeps: every changed file the user didn't exclude. */
export const selectedCommitFiles = (
  files: ReadonlyArray<CommitDialogFile>,
  excluded: ReadonlyArray<string>,
) => files.filter((file) => !excluded.includes(file.path));

const formatCount = (value: number) => value.toLocaleString();

const CommitDialogDef = Html.component({
  name: "CommitDialog",
  props: CommitDialogProps,
  model: CommitDialogModel,
  message: CommitDialogMessage,
  events: CommitDialogEvents,
  reads: { i18n: I18n },
});

const commit = (
  props: CommitDialogProps,
  model: CommitDialogModel,
  featureBranch: boolean,
): ReturnType<typeof RunCommit.make> => {
  const selected = selectedCommitFiles(props.files, model.excluded);
  return RunCommit.make({
    environmentId: props.environmentId,
    cwd: props.cwd,
    threadId: props.threadId,
    commitMessage: model.message.trim(),
    featureBranch,
    // All files is the server's default; a narrowed list names them.
    filePaths: model.excluded.length === 0 ? null : selected.map((file) => file.path),
  });
};

/** apps/web GitActionsControl's commit dialog: review the files, then commit. */
export const CommitDialogNoDeps = CommitDialogDef.make({
  init: () => ({ message: "", editingFiles: false, excluded: [], pending: false, error: null }),
  update: {
    UpdatedMessage: ($, { value }) => $.evolve({ message: value }),
    ToggledEditFiles: ($) => $.evolve({ editingFiles: !$.model.editingFiles }),
    ToggledFile: ($, { path }) =>
      $.evolve({
        excluded: $.model.excluded.includes(path)
          ? $.model.excluded.filter((entry) => entry !== path)
          : [...$.model.excluded, path],
      }),
    ToggledAllFiles: ($) =>
      $.evolve({
        excluded: $.model.excluded.length === 0 ? $.props.files.map((file) => file.path) : [],
      }),
    PressedCommit: ($, { featureBranch }) => {
      if ($.model.pending) return $;
      if (selectedCommitFiles($.props.files, $.model.excluded).length === 0) return $;
      return $.evolve({ pending: true, error: null }).run(commit($.props, $.model, featureBranch));
    },
    PressedCancel: ($) => ($.model.pending ? $ : $.emit(CommitDialogEvents.RequestedClose())),
    SucceededCommit: ($) =>
      $.evolve({ pending: false })
        .emit(CommitDialogEvents.Committed())
        .emit(CommitDialogEvents.RequestedClose()),
    // The message stays, as apps/web restores it when the commit fails.
    FailedCommit: ($, { message }) => $.evolve({ pending: false, error: message }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const files = props.files;
    const selected = selectedCommitFiles(files, model.excluded);
    const allSelected = model.excluded.length === 0;
    const noneSelected = selected.length === 0;
    const additions = selected.reduce((sum, file) => sum + file.insertions, 0);
    const deletions = selected.reduce((sum, file) => sum + file.deletions, 0);
    const counts = (insertions: number, removed: number) =>
      h.span
        .class("shrink-0 font-mono")
        .children(
          h.span.class("text-diff-addition").children(`+${formatCount(insertions)}`),
          h.span.class("text-muted-foreground").children(" / "),
          h.span.class("text-diff-deletion").children(`-${formatCount(removed)}`),
        );
    const fileRow = (file: CommitDialogFile) => {
      const isExcluded = model.excluded.includes(file.path);
      return h.div
        .key(file.path)
        .class("flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono hover:bg-accent/50")
        .children(
          model.editingFiles
            ? Checkbox(h, {
                key: `include:${file.path}`,
                checked: !isExcluded,
                label: m(msg("Include {path}", { path: file.path })),
                onCheckedChange: () => CommitDialogMessage.ToggledFile({ path: file.path }),
              })
            : null,
          h.span
            .attr("title", file.path)
            .attr("dir", "rtl")
            .class(`min-w-0 flex-1 truncate text-left${isExcluded ? " text-muted-foreground" : ""}`)
            .children(h.bdi.children(file.path)),
          isExcluded
            ? h.span.class("shrink-0 text-muted-foreground").children(m(msg("Excluded")))
            : counts(file.insertions, file.deletions),
        );
    };
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => CommitDialogMessage.PressedCancel() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Commit changes"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg(
                    "Review and confirm your commit. Leave the message blank to auto-generate one.",
                  ),
                ),
              ),
            ),
            Dialog.Panel(h).children(
              h.div
                .class(
                  "space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5",
                )
                .children(
                  h.div
                    .class("grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1")
                    .children(
                      h.span
                        .class("text-muted-foreground")
                        .children(m(msg("Folder", { $context: "the folder Git actions run in" }))),
                      h.span.class("min-w-0 truncate font-medium").children(props.folderName),
                      h.span
                        .class("text-muted-foreground")
                        .children(m(msg("Branch", { $context: "git branch" }))),
                      h.span
                        .class("flex items-center justify-between gap-2")
                        .children(
                          h.span
                            .class("font-medium")
                            .children(props.branch ?? m(msg("(detached HEAD)"))),
                          props.isDefaultBranch
                            ? h.span
                                .class("text-right text-warning")
                                .children(m(msg("Default branch")))
                            : null,
                        ),
                    ),
                  h.div.class("space-y-1").children(
                    h.div.class("flex items-center justify-between").children(
                      h.div.class("flex items-center gap-2").children(
                        model.editingFiles && files.length > 0
                          ? Checkbox(h, {
                              key: "include-all",
                              checked: allSelected,
                              label: m(msg("Include all files")),
                              onCheckedChange: () => CommitDialogMessage.ToggledAllFiles(),
                            })
                          : null,
                        h.span.class("text-muted-foreground").children(m(msg("Files"))),
                        !allSelected && !model.editingFiles
                          ? h.span.class("text-muted-foreground").children(
                              m(
                                msg("({selected} of {total})", {
                                  selected: selected.length,
                                  total: files.length,
                                }),
                              ),
                            )
                          : null,
                      ),
                      files.length > 0
                        ? Button(h, {
                            variant: "ghost",
                            size: "xs",
                            onPress: CommitDialogMessage.ToggledEditFiles(),
                          }).children(
                            model.editingFiles
                              ? m(msg("Done", { $context: "button, finish editing the file list" }))
                              : m(msg("Edit", { $context: "verb" })),
                          )
                        : null,
                    ),
                    files.length === 0
                      ? h.p.class("font-medium").children(m(msg("none", { $context: "no files" })))
                      : h.div
                          .class("space-y-2")
                          .children(
                            h.div
                              .class(
                                "h-44 overflow-y-auto rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5",
                              )
                              .children(h.div.class("space-y-1 p-1").children(files.map(fileRow))),
                            h.div.class("flex justify-end").children(counts(additions, deletions)),
                          ),
                  ),
                ),
              h.div.class("space-y-1").children(
                h.p.class("text-sm font-medium").children(m(msg("Commit message (optional)"))),
                Textarea(h, { size: "sm" })
                  .attr("aria-label", m(msg("Commit message")))
                  .attr("placeholder", m(msg("Leave empty to auto-generate")))
                  .attr("readonly", model.pending ? "" : undefined)
                  .value(model.message)
                  .on("input", ({ value }) => CommitDialogMessage.UpdatedMessage({ value }))
                  .on("keydown", ({ key, meta, ctrl, repeat, composing }) =>
                    key === "Enter" && (meta || ctrl) && !repeat && !composing
                      ? CommitDialogMessage.PressedCommit({ featureBranch: false })
                      : undefined,
                  ),
              ),
              model.error === null
                ? null
                : h.p.attr("role", "alert").class("text-xs text-destructive").children(model.error),
            ),
            Dialog.Footer(h, { variant: "bare" }).children(
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: model.pending,
                onPress: CommitDialogMessage.PressedCancel(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: model.pending || noneSelected,
                onPress: CommitDialogMessage.PressedCommit({ featureBranch: true }),
              }).children(m(msg("Commit on new branch"))),
              Button(h, {
                size: "sm",
                disabled: model.pending || noneSelected,
                onPress: CommitDialogMessage.PressedCommit({ featureBranch: false }),
              }).children(
                model.pending ? m(msg("Committing...")) : m(msg("Commit", { $context: "verb" })),
              ),
            ),
          ],
        }),
    });
  },
});

export const CommitDialog = CommitDialogNoDeps.pipe(Component.provide(RunCommit.layer));
