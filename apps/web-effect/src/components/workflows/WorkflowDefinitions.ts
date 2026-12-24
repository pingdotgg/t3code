import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Query from "effect/ui/Query";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { Plus, X } from "lucide";

import { Alert, Button, ConfirmDialog, Input, LucideIcon, PlainButton } from "../../ui/index.ts";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorkflowDefinitionFiles, WorkflowDefinitionProblem } from "@t3tools/contracts/workflow";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { isMacPlatform, resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { DeclineNavigation } from "../../lib/navigationBlocks.ts";
import { DiffsContainer } from "../../lib/pierreDiff.ts";
import * as Environments from "../../services/Environments.ts";
import { RenderEditableFile } from "../files/editableFile.ts";
import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Icons } from "../Icons.ts";
import { interleave, part } from "./workflowUi.ts";

const normalizeLineBreaks = (text: string) => text.replace(/\r\n?/g, "\n");
const MAC = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

/** apps/web's isSaveChord: plain Cmd+S on macOS or Ctrl+S elsewhere; another modifier is another shortcut. */
export const isSaveChord = (
  press: Pick<Html.KeyPayload, "key" | "code" | "meta" | "ctrl" | "shift" | "alt">,
  mac: boolean,
) =>
  (mac ? press.meta && !press.ctrl : press.ctrl && !press.meta) &&
  !press.shift &&
  !press.alt &&
  resolveEventKeys({
    key: press.key,
    code: press.code,
    metaKey: press.meta,
    ctrlKey: press.ctrl,
    shiftKey: press.shift,
    altKey: press.alt,
  }).has("s");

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
  /** The environment whose files these are, to ask whether this session may save them. */
  environmentId: Schema.optional(EnvironmentId),
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
  /** One server's list among every server's: the page scrolls, and the folder alone heads it. */
  grouped: Schema.optional(Schema.Boolean),
});

/** apps/web's saveWorkflowDefinition permission: saving and deleting need terminal operate. */
export class GetWorkflowWriteAccess extends Query.Service<GetWorkflowWriteAccess>()(
  "workflows/GetWorkflowWriteAccess",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Boolean,
    error: Environments.SessionGrantsError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments
          .sessionGrants(environmentId)
          .pipe(
            Effect.map(
              (grants) =>
                grants.authenticated &&
                clientRpcRequiredScopes(WS_METHODS.workflowsSaveDefinition, undefined).every(
                  (scope) => grants.scopes.includes(scope),
                ),
            ),
          );
    }),
  );
}

export const WorkflowDefinitionsModel = Schema.Struct({
  files: Schema.NullOr(WorkflowDefinitionFiles),
  loadError: Schema.NullOr(Schema.String),
  naming: Schema.NullOr(Schema.String),
  drafts: Schema.Record(Schema.String, Schema.String),
  confirmingDelete: Schema.Boolean,
  /** apps/web's "Leave without saving?": the navigation a draft stopped, while it asks. */
  leaving: ConfirmDialog.State(Router.Attempt),
  /** The person chose to leave; the draft no longer holds the router. */
  released: Schema.Boolean,
  /** Bumped by Discard, so the editor starts over from the disk's text. */
  discards: Schema.Number,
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
  HeldSaveShortcut: {},
  LeavingWithDraft: { attempt: Router.Attempt },
  ConfirmedLeave: {},
  CancelledLeave: {},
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

export class LoadDefinitions extends Command.Service<LoadDefinitions>()(
  "workflows/LoadDefinitions",
  {
    args: {},
    success: WorkflowDefinitionsMessage,
  },
) {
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

export class SaveDefinition extends Command.Service<SaveDefinition>()("workflows/SaveDefinition", {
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

/** Saving is allowed unless the session is known to lack the scope; a draft is never stranded. */
const canSaveOf = (access: AsyncResult.AsyncResult<boolean, unknown> | undefined) =>
  access === undefined || !AsyncResult.isSuccess(access) || access.value;

/** apps/web asks before the tab closes with an unsaved draft; held while the draft is. */
// The block this file drops is released when its Subscription's fiber ends, after this update's
// Commands start, so a Router.Retry issued with the release is stopped by the closing block.
class RetryLeave extends Command.Service<RetryLeave>()("workflows/RetryLeave", {
  args: { attempt: Router.Attempt },
  success: Router.Outcome,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ attempt }) =>
          Effect.gen(function* () {
            for (let tick = 0; tick < 20 && router.blocked(); tick++) yield* Effect.yieldNow;
            return yield* router.retry(attempt);
          }),
    ),
  );
}

export const HoldUnload = Mount.makeStream("HoldUnload", { args: {} }, () =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const ask = (event: BeforeUnloadEvent) => event.preventDefault();
        globalThis.addEventListener?.("beforeunload", ask);
        return ask;
      }),
      (ask) => Effect.sync(() => globalThis.removeEventListener?.("beforeunload", ask)),
    ),
  ),
);

/** The open file has edits the disk doesn't. */
const dirtyOf = (props: { readonly file: string | null }, model: WorkflowDefinitionsModel) => {
  const name = props.file;
  if (name === null || model.files === null) return false;
  const shown = model.files.files.find((file) => file.name === name) ?? null;
  const draft = model.drafts[name];
  return (
    shown === null ||
    (draft !== undefined && normalizeLineBreaks(draft) !== normalizeLineBreaks(shown.source))
  );
};

const withoutKey = (record: Readonly<Record<string, string>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

export const WorkflowDefinitions = Html.component({
  name: "WorkflowDefinitions",
  props: WorkflowDefinitionsProps,
  model: WorkflowDefinitionsModel,
  message: WorkflowDefinitionsMessage,
  events: WorkflowDefinitionsEvents,
  reads: { i18n: I18n },
  queries: {
    access: {
      query: GetWorkflowWriteAccess,
      args: ({ props }) =>
        props.environmentId === undefined ? undefined : { environmentId: props.environmentId },
    },
  },
})
  .make({
    subscriptions: ({ props, model }) => [
      !model.released &&
        dirtyOf(props, model) &&
        Router.blocked("workflow-definition-draft", (attempt) =>
          WorkflowDefinitionsMessage.LeavingWithDraft({ attempt }),
        ),
    ],
    init: ($) =>
      $.set({
        files: null,
        loadError: null,
        naming: null,
        drafts: {},
        confirmingDelete: false,
        leaving: null,
        released: false,
        discards: 0,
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
      LeavingWithDraft: ($, { attempt }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          leaving: ConfirmDialog.opened(
            {
              title: m(msg("Leave without saving? Your changes to this file are lost.")),
              confirmLabel: m(msg("Leave")),
              destructive: true,
            },
            attempt,
          ),
        });
      },
      ConfirmedLeave: ($) => {
        const leaving = $.model.leaving;
        if (leaving === null) return $.model;
        return $.evolve({ leaving: ConfirmDialog.closed, released: true }).run(
          RetryLeave.make({ attempt: leaving.subject }).pipe(Command.asNoop),
        );
      },
      CancelledLeave: ($) =>
        $.evolve({ leaving: ConfirmDialog.closed }).run(DeclineNavigation.make({})),
      HeldSaveShortcut: ($) => $.model,
      PressedSave: ($) => {
        const name = $.props.file;
        if (name === null || !canSaveOf($.queries.access)) return $.model;
        const onDisk = $.model.files?.files.find((file) => file.name === name)?.source;
        const source = $.model.drafts[name] ?? onDisk ?? NEW_FILE;
        return $.evolve({ refusal: null, saved: null }).run(SaveDefinition.make({ name, source }));
      },
      PressedDiscard: ($) => {
        const name = $.props.file;
        return name === null
          ? $.model
          : $.evolve({
              drafts: (drafts) => withoutKey(drafts, name),
              discards: (count) => count + 1,
            });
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
                  title: messagesFor($.reads.i18n.locale)(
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
                  title: messagesFor($.reads.i18n.locale)(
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
            title: messagesFor($.reads.i18n.locale)(
              kind === "save"
                ? msg("Could not save")
                : msg("Not deleted. Nothing changed on the server."),
            ),
            problems: [{ message }],
          },
        }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const theme = h.props.theme ?? "dark";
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
                          .children(`${m(msg`Line ${{ line: problem.line }}:`)} `),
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
        const canSave = canSaveOf(h.queries.access);
        const status = m(
          !canSave
            ? msg("Read-only")
            : saving
              ? msg("Checking…")
              : dirty
                ? msg("Unsaved changes")
                : shown !== null && shown.problems.length > 0
                  ? msg("Does not load")
                  : msg("Saved and running"),
        );
        return h.div.class("flex min-h-0 flex-1 flex-col").children(
          ConfirmDialog.Root(h, {
            m,
            state: model.leaving,
            onConfirm: WorkflowDefinitionsMessage.ConfirmedLeave(),
            onCancel: WorkflowDefinitionsMessage.CancelledLeave(),
          }),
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
                    m(msg({ context: "verb, drop unsaved changes to the workflow file" })`Discard`),
                  )
                : null,
              files.single || shown === null || !canSave
                ? null
                : Button(h, {
                    variant: "destructive-outline",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedDelete(),
                  }).children(m(msg({ context: "verb, delete the workflow file" })`Delete`)),
              canSave
                ? Button(h, {
                    variant: "default",
                    size: "compact",
                    onPress: WorkflowDefinitionsMessage.PressedSave(),
                    disabled: saving || !dirty,
                  }).children(m(msg({ context: "verb, save the workflow file" })`Save`))
                : null,
            ),
          model.confirmingDelete
            ? Alert(h, { variant: "error", size: "sm", plainText: true })
                .attr("role", "alertdialog")
                .attr("aria-label", m(msg("Delete file")))
                .class("mx-3 mt-3 flex shrink-0 items-center gap-2")
                .children(
                  h.span
                    .class("min-w-0 flex-1")
                    .children(
                      m(
                        msg`Delete ${{ file: name }}? The workflows it defines can no longer be started.`,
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
                  }).children(m(msg({ context: "verb, delete the workflow file" })`Delete`)),
                )
            : null,
          shown !== null && shown.problems.length > 0 && model.refusal === null
            ? ProblemList(
                m(msg("The file on disk does not load. The last version that did keeps running.")),
                shown.problems,
              )
            : null,
          between,
          dirty
            ? h.div.attr("hidden", "").onMount(HoldUnload({}).pipe(Mount.map(() => Component.noop)))
            : null,
          // apps/web's editor: Pierre's, highlighted, with the file's problems underlined.
          h.div
            .attr("role", "group")
            .attr("aria-label", m(msg`Source of ${{ file: name }}`))
            .class("t3-pierre-diff min-h-0 flex-1 overflow-auto bg-background")
            .on(
              "keydown",
              (press) =>
                press.composing || !isSaveChord(press, MAC)
                  ? undefined
                  : press.repeat
                    ? WorkflowDefinitionsMessage.HeldSaveShortcut()
                    : WorkflowDefinitionsMessage.PressedSave(),
              { preventDefault: true },
            )
            .children(
              h.pre.class("sr-only").children(source.slice(0, 20000)),
              DiffsContainer(h)
                .key(`source:${name}:${theme}:${model.discards}`)
                .class("block [&:not(:defined)>*]:hidden")
                .onMount(
                  RenderEditableFile({
                    fileName: name,
                    // Pierre's editor holds the draft; only the disk's text is passed in.
                    contents: onDisk,
                    theme,
                    wrap: false,
                    revealLine: 0,
                    commentable: false,
                    slots: [],
                    drafting: null,
                    // A draft stays editable while saving isn't allowed, so it is not lost.
                    editable: canSave || dirty,
                    markers: (shown?.problems ?? []).flatMap((problem) =>
                      problem.line === undefined
                        ? []
                        : [{ line: problem.line, message: problem.message }],
                    ),
                  }).pipe(
                    Mount.map((output) =>
                      output._tag === "Edited"
                        ? WorkflowDefinitionsMessage.UpdatedSource({
                            name,
                            value: output.contents,
                          })
                        : Component.noop,
                    ),
                  ),
                ),
            ),
        );
      }

      const grouped = h.props.grouped === true;
      return h.div.class("flex min-h-0 flex-1 flex-col").children(
        between,
        h.div
          .class("scrollbar-gutter-both", grouped ? "contents" : "min-h-0 flex-1 overflow-auto")
          .children(
            h.div
              .class(grouped ? "space-y-3" : "mx-auto w-full max-w-3xl space-y-3 p-4 sm:p-6")
              .children(
                h.div.class("flex items-start gap-3").children(
                  grouped
                    ? h.code
                        .class("min-w-0 flex-1 self-center break-all text-xs text-muted-foreground")
                        .children(files.directory)
                    : h.p.class("min-w-0 flex-1 text-xs text-muted-foreground").children(
                        interleave(
                          m(
                            msg`Every file in ${{ directory: part("directory") }} defines workflows. A change to one is picked up without a restart.`,
                          ),
                          {
                            directory: h.code
                              .class("font-mono text-foreground")
                              .children(files.directory),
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
                              width: "w-40",
                              onUpdate: (value) =>
                                WorkflowDefinitionsMessage.UpdatedNaming({ value }),
                            })
                              .attr("dir", "ltr")
                              .attr("aria-label", m(msg("File name")))
                              .attr("placeholder", "release.ts"),
                            Button(h, {
                              variant: "outline",
                              size: "compact",
                              type: "submit",
                            }).children(
                              m(msg({ context: "verb, create the workflow file" })`Create`),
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
                            onPress: WorkflowDefinitionsMessage.PressedOpenFile({
                              name: file.name,
                            }),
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
                                  h.span
                                    .class("block truncate font-mono text-sm")
                                    .children(file.name),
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
    Component.provide(GetWorkflowWriteAccess.layer),
    Component.provide(SaveDefinition.layer),
    Component.provide(DeleteDefinition.layer),
    Component.provide(RetryLeave.layer),
    Component.provide(DeclineNavigation.layer),
  );
