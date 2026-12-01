import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Plus, X } from "lucide";

import { Alert, Button, Input, LucideIcon, PlainButton } from "../../ui/index.ts";
import { WorkflowDefinitionFiles, WorkflowDefinitionProblem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Icons } from "../Icons.ts";
import { interleave, part } from "./workflowUi.ts";

const normalizeLineBreaks = (text: string) => text.replace(/\r\n?/g, "\n");

const NEW_FILE = `const { workflow, step, agent, ask, stop } = T3;

workflow(
  "my-workflow",
  { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    // yield* agent("first", { project: "/path/to/project", brief: "What to do." });
  }),
);
`;

const Refusal = Schema.Struct({
  title: Schema.String,
  problems: Schema.Array(WorkflowDefinitionProblem),
});

export const WorkflowDefinitionsProps = Schema.Struct({
  /** The open file, or null for the list. */
  file: Schema.NullOr(Schema.String),
});

export const WorkflowDefinitionsModel = Schema.Struct({
  files: Schema.NullOr(WorkflowDefinitionFiles),
  loadError: Schema.NullOr(Schema.String),
  naming: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.String),
  confirmingDelete: Schema.Boolean,
  refusal: Schema.NullOr(Refusal),
  saved: Schema.NullOr(Schema.String),
});
export type WorkflowDefinitionsModel = typeof WorkflowDefinitionsModel.Type;

export const WorkflowDefinitionsMessage = UiSchema.TaggedEnum({
  SucceededLoadDefinitions: { files: WorkflowDefinitionFiles },
  FailedLoadDefinitions: { message: Schema.String },
  PressedNewFile: {},
  UpdatedNaming: { value: Schema.String },
  SubmittedNaming: {},
  PressedCancelNaming: {},
  PressedOpenFile: { name: Schema.NullOr(Schema.String) },
  UpdatedSource: { name: Schema.String, value: Schema.String },
  PressedSave: {},
  PressedDiscard: {},
  PressedDelete: {},
  PressedConfirmDelete: {},
  PressedKeepFile: {},
  SucceededSave: {
    name: Schema.String,
    changed: Schema.Boolean,
    problems: Schema.Array(WorkflowDefinitionProblem),
  },
  SucceededDelete: {
    name: Schema.String,
    changed: Schema.Boolean,
    problems: Schema.Array(WorkflowDefinitionProblem),
  },
  FailedChange: { kind: Schema.Literals(["save", "delete"]), message: Schema.String },
});
export type WorkflowDefinitionsMessage = typeof WorkflowDefinitionsMessage.Type;

export const WorkflowDefinitionsEvents = UiSchema.TaggedEnum({
  RequestedOpenFile: { name: Schema.NullOr(Schema.String) },
});

class LoadDefinitions extends Command.Service<LoadDefinitions>()("workflows/LoadDefinitions", {
  args: {},
  success: WorkflowDefinitionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) => () =>
        api.getDefinitions.pipe(
          Effect.match({
            onSuccess: (files) => WorkflowDefinitionsMessage.SucceededLoadDefinitions({ files }),
            onFailure: (error) =>
              WorkflowDefinitionsMessage.FailedLoadDefinitions({
                message: WorkflowsApi.workflowsErrorText(error),
              }),
          }),
        ),
    ),
  );
}

class SaveDefinition extends Command.Service<SaveDefinition>()("workflows/SaveDefinition", {
  args: { name: Schema.String, source: Schema.String },
  success: WorkflowDefinitionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ name, source }) =>
          api.saveDefinition({ name, source }).pipe(
            Effect.match({
              onSuccess: (result) => WorkflowDefinitionsMessage.SucceededSave({ name, ...result }),
              onFailure: (error) =>
                WorkflowDefinitionsMessage.FailedChange({
                  kind: "save",
                  message: WorkflowsApi.workflowsErrorText(error),
                }),
            }),
          ),
    ),
  );
}

class DeleteDefinition extends Command.Service<DeleteDefinition>()("workflows/DeleteDefinition", {
  args: { name: Schema.String },
  success: WorkflowDefinitionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ name }) =>
          api.deleteDefinition(name).pipe(
            Effect.match({
              onSuccess: (result) =>
                WorkflowDefinitionsMessage.SucceededDelete({ name, ...result }),
              onFailure: (error) =>
                WorkflowDefinitionsMessage.FailedChange({
                  kind: "delete",
                  message: WorkflowsApi.workflowsErrorText(error),
                }),
            }),
          ),
    ),
  );
}

const withoutKey = (record: Readonly<Record<string, string>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

export const WorkflowDefinitions = Html.component({
  name: "WorkflowDefinitions",
  props: WorkflowDefinitionsProps,
  model: WorkflowDefinitionsModel,
  message: WorkflowDefinitionsMessage,
  events: WorkflowDefinitionsEvents,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) =>
      $.set({
        files: null,
        loadError: null,
        naming: null,
        drafts: {},
        confirmingDelete: false,
        refusal: null,
        saved: null,
      }).run(LoadDefinitions.make({})),
    update: {
      SucceededLoadDefinitions: ($, { files }) => $.evolve({ files, loadError: null }),
      FailedLoadDefinitions: ($, { message }) => $.evolve({ loadError: message }),
      PressedNewFile: ($) => $.evolve({ naming: "" }),
      UpdatedNaming: ($, { value }) => $.evolve({ naming: value }),
      PressedCancelNaming: ($) => $.evolve({ naming: null }),
      SubmittedNaming: ($) => {
        const wanted = ($.model.naming ?? "").trim();
        if (wanted === "") return $.model;
        const name = /\.(ts|mts|js|mjs)$/.test(wanted) ? wanted : `${wanted}.ts`;
        return $.evolve({ naming: null, refusal: null }).emit(
          WorkflowDefinitionsEvents.RequestedOpenFile({ name }),
        );
      },
      PressedOpenFile: ($, { name }) =>
        $.evolve({ refusal: null, saved: null, confirmingDelete: false }).emit(
          WorkflowDefinitionsEvents.RequestedOpenFile({ name }),
        ),
      UpdatedSource: ($, { name, value }) =>
        $.evolve({ drafts: (drafts) => ({ ...drafts, [name]: value }), saved: null }),
      PressedSave: ($) => {
        const name = $.props.file;
        if (name === null) return $.model;
        const onDisk = $.model.files?.files.find((file) => file.name === name)?.source;
        const source = $.model.drafts[name] ?? onDisk ?? NEW_FILE;
        return $.evolve({ refusal: null, saved: null }).run(SaveDefinition.make({ name, source }));
      },
      PressedDiscard: ($) => {
        const name = $.props.file;
        return name === null ? $.model : $.evolve({ drafts: (drafts) => withoutKey(drafts, name) });
      },
      PressedDelete: ($) => $.evolve({ confirmingDelete: true }),
      PressedKeepFile: ($) => $.evolve({ confirmingDelete: false }),
      PressedConfirmDelete: ($) => {
        const name = $.props.file;
        return name === null
          ? $.model
          : $.evolve({ confirmingDelete: false, refusal: null }).run(
              DeleteDefinition.make({ name }),
            );
      },
      SucceededSave: ($, { name, changed, problems }) =>
        $.evolve({
          drafts: (drafts) => (changed ? withoutKey(drafts, name) : drafts),
          saved: changed && problems.length === 0 ? name : null,
          refusal:
            problems.length === 0
              ? null
              : {
                  title: messagesFor($.reads.i18n?.locale)(
                    changed
                      ? msg("Saved, but it does not run yet.")
                      : msg("Not saved. Nothing changed on the server."),
                  ),
                  problems,
                },
        }).run(LoadDefinitions.make({})),
      SucceededDelete: ($, { name, changed, problems }) => {
        const step = $.evolve({
          drafts: (drafts) => withoutKey(drafts, name),
          refusal:
            problems.length === 0
              ? null
              : {
                  title: messagesFor($.reads.i18n?.locale)(
                    changed
                      ? msg("Deleted, but what runs has not caught up yet.")
                      : msg("Not deleted. Nothing changed on the server."),
                  ),
                  problems,
                },
        }).run(LoadDefinitions.make({}));
        return changed
          ? step.emit(WorkflowDefinitionsEvents.RequestedOpenFile({ name: null }))
          : step;
      },
      FailedChange: ($, { kind, message }) =>
        $.evolve({
          refusal: {
            title: messagesFor($.reads.i18n?.locale)(
              kind === "save"
                ? msg("Could not save")
                : msg("Not deleted. Nothing changed on the server."),
            ),
            problems: [{ message }],
          },
        }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const ProblemList = (title: string, problems: ReadonlyArray<WorkflowDefinitionProblem>) =>
        Alert(h, { variant: "error", size: "sm" })
          .class("mx-3 mt-3 shrink-0")
          .children(
            h.p.class("font-medium text-destructive").children(title),
            h.ul.class("mt-1 max-h-32 space-y-1 overflow-auto text-muted-foreground").children(
              problems.map((problem) =>
                h.li
                  .key(`${problem.line}:${problem.message}`)
                  .class("whitespace-pre-wrap")
                  .children(
                    problem.line === undefined
                      ? null
                      : h.span
                          .class("font-mono text-foreground")
                          .children(`${m(msg("Line {line}:", { line: problem.line }))} `),
                    problem.message,
                  ),
              ),
            ),
          );

      const files = model.files;
      if (files === null) {
        return model.loadError !== null
          ? h.div
              .class("flex min-h-0 flex-1 flex-col")
              .children(
                ProblemList(m(msg("Could not read the workflow files")), [
                  { message: model.loadError },
                ]),
              )
          : h.p
              .attr("role", "status")
              .class("p-6 text-sm text-muted-foreground")
              .children(m(msg("Loading the workflow files…")));
      }

      const between = h.div.children(
        files.problems.length === 0 || model.refusal !== null
          ? null
          : ProblemList(
              m(msg("These files do not fit together. What ran before keeps running.")),
              files.problems,
            ),
        model.refusal === null ? null : ProblemList(model.refusal.title, model.refusal.problems),
      );

      const name = h.props.file;
      if (name !== null) {
        const shown = files.files.find((file) => file.name === name) ?? null;
        const onDisk = shown?.source ?? NEW_FILE;
        const draft = model.drafts[name];
        const source = draft ?? onDisk;
        // A textarea reports every line break as `\n`, so undoing an edit to a CRLF file is clean.
        const dirty =
          shown === null ||
          (draft !== undefined && normalizeLineBreaks(draft) !== normalizeLineBreaks(onDisk));
        const saving = h.isRunning(SaveDefinition);
        const status = m(
          saving
            ? msg("Checking…")
            : dirty
              ? msg("Unsaved changes")
              : shown !== null && shown.problems.length > 0
                ? msg("Does not load")
                : msg("Saved and running"),
        );
        return h.div.class("flex min-h-0 flex-1 flex-col").children(
          h.div
            .class("flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 text-xs")
            .children(
              h.span
                .class("min-w-0 flex-1 truncate font-mono text-muted-foreground")
                .children(`${files.directory}/${name}`),
              h.span.attr("role", "status").class("text-muted-foreground").children(status),
              draft !== undefined && shown !== null
                ? Button(h, {
                    variant: "ghost-muted",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedDiscard(),
                  }).children(
                    m(
                      msg("Discard", {
                        $context: "verb, drop unsaved changes to the workflow file",
                      }),
                    ),
                  )
                : null,
              files.single || shown === null
                ? null
                : Button(h, {
                    variant: "destructive-outline",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedDelete(),
                  }).children(m(msg("Delete", { $context: "verb, delete the workflow file" }))),
              Button(h, {
                variant: "default",
                size: "compact",
                onPress: WorkflowDefinitionsMessage.PressedSave(),
                disabled: saving || !dirty,
              }).children(m(msg("Save", { $context: "verb, save the workflow file" }))),
            ),
          model.confirmingDelete
            ? Alert(h, { variant: "error", size: "sm" })
                .attr("role", "alertdialog")
                .attr("aria-label", m(msg("Delete file")))
                .class("mx-3 mt-3 flex shrink-0 items-center gap-2 text-foreground")
                .children(
                  h.span.class("min-w-0 flex-1").children(
                    m(
                      msg("Delete {file}? The workflows it defines can no longer be started.", {
                        file: name,
                      }),
                    ),
                  ),
                  Button(h, {
                    variant: "outline",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedKeepFile(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    variant: "destructive",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedConfirmDelete(),
                  }).children(m(msg("Delete", { $context: "verb, delete the workflow file" }))),
                )
            : null,
          shown !== null && shown.problems.length > 0 && model.refusal === null
            ? ProblemList(
                m(msg("The file on disk does not load. The last version that did keeps running.")),
                shown.problems,
              )
            : null,
          between,
          h.textarea
            .attr("aria-label", m(msg("Source of {file}", { file: name })))
            .attr("spellcheck", "false")
            .class(
              "min-h-0 flex-1 resize-none bg-code p-4 font-mono text-[13px] leading-5 text-code-foreground outline-none",
            )
            .value(source)
            .on("input", ({ value }) => WorkflowDefinitionsMessage.UpdatedSource({ name, value })),
        );
      }

      return h.div.class("flex min-h-0 flex-1 flex-col").children(
        between,
        h.div.class("min-h-0 flex-1 overflow-auto").children(
          h.div.class("mx-auto w-full max-w-3xl space-y-3 p-4 sm:p-6").children(
            h.div.class("flex items-start gap-3").children(
              h.p.class("min-w-0 flex-1 text-xs text-muted-foreground").children(
                interleave(
                  m(
                    msg(
                      "Every file in {directory} defines workflows. A change to one is picked up without a restart.",
                      { directory: part("directory") },
                    ),
                  ),
                  {
                    directory: h.code.class("font-mono text-foreground").children(files.directory),
                  },
                ),
              ),
              files.single
                ? null
                : model.naming === null
                  ? Button(h, {
                      variant: "outline",
                      size: "sm",
                      onPress: WorkflowDefinitionsMessage.PressedNewFile(),
                    }).children(LucideIcon(h, Plus), m(msg("New file")))
                  : h.form
                      .class("flex shrink-0 items-center gap-1")
                      .on("submit", WorkflowDefinitionsMessage.SubmittedNaming())
                      .children(
                        Input(h, {
                          value: model.naming,
                          size: "sm",
                          onUpdate: (value) => WorkflowDefinitionsMessage.UpdatedNaming({ value }),
                        })
                          .attr("aria-label", m(msg("File name")))
                          .attr("placeholder", "release.ts")
                          .class("w-40"),
                        Button(h, { variant: "outline", size: "compact", type: "submit" }).children(
                          m(msg("Create", { $context: "verb, create the workflow file" })),
                        ),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "icon-xs",
                          onPress: WorkflowDefinitionsMessage.PressedCancelNaming(),
                        })
                          .attr("aria-label", m(msg("Cancel new file")))
                          .children(LucideIcon(h, X)),
                      ),
            ),
            files.files.length === 0
              ? h.p
                  .class(
                    "rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground",
                  )
                  .children(
                    m(
                      msg(
                        "No workflows yet. Make the first file here, or ask an agent to write one in that folder.",
                      ),
                    ),
                  )
              : h.ul.class("divide-y divide-border rounded-lg border border-border").children(
                  files.files.map((file) =>
                    h.li.key(file.name).children(
                      PlainButton(h, {
                        onPress: WorkflowDefinitionsMessage.PressedOpenFile({ name: file.name }),
                      })
                        .class(
                          "flex w-full items-center gap-3 px-3 py-2.5 text-start hover:bg-surface-raised/50",
                        )
                        .children(
                          h.span
                            .class("shrink-0 text-muted-foreground")
                            .children(Icons.fileCode(h, 15)),
                          h.span
                            .class("min-w-0 flex-1")
                            .children(
                              h.span.class("block truncate font-mono text-sm").children(file.name),
                              h.span
                                .class("block truncate text-xs text-muted-foreground")
                                .children(
                                  file.workflows.length === 0
                                    ? m(msg("Defines no workflows"))
                                    : file.workflows
                                        .map((tag) => tag.replace(/@\d+$/, ""))
                                        .join(", "),
                                ),
                            ),
                          file.problems.length > 0
                            ? h.span
                                .class("shrink-0 text-xs font-medium text-destructive")
                                .children(m(msg("Does not load")))
                            : null,
                        ),
                    ),
                  ),
                ),
          ),
        ),
      );
    },
  })
  .pipe(
    Component.provide(LoadDefinitions.layer),
    Component.provide(SaveDefinition.layer),
    Component.provide(DeleteDefinition.layer),
  );
