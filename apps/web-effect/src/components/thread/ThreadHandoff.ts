import { handoffRequestTarget } from "@t3tools/client-runtime/handoff-request";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectId,
  ScopedThreadRef,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { MonitorUp } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProjectItem } from "../../model.ts";
import { GetThreadHandoffOptions } from "../../queries/GetThreadHandoffOptions.ts";
import * as Environments from "../../services/Environments.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import {
  Button,
  Dialog,
  InlineButton,
  LucideIcon,
  RadioGroup,
  Select,
  Spinner,
} from "../../ui/index.ts";
import { Toaster } from "../../ui/Toaster.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";

// Port of apps/web's ThreadHandoffDialog and HandoffRequestCard: moving a thread, with its
// conversation and code, to a machine its environment links to.

const MoveArgs = {
  thread: ScopedThreadRef,
  /** The machine to move to. */
  environmentId: EnvironmentId,
  projectId: Schema.optional(ProjectId),
  /** The agent's request this answers, when it answers one. */
  turnItemId: Schema.optional(TurnItemId),
};

const MoveArgsSchema = Schema.Struct(MoveArgs);

/** The server's reason when it gave one, as apps/web shows `error.message`. */
const failureText = (error: { readonly cause?: unknown }): string | null =>
  error.cause instanceof Error ? error.cause.message : null;

/**
 * apps/web threadHandoffEnvironment.start: starts the move on the thread's machine. A move that
 * finished at once is made the user's where it landed, when this client reaches that machine;
 * otherwise the moved thread offers that itself.
 */
const makeStartMove = Effect.gen(function* () {
  const inEnvironment = yield* makeInEnvironment;
  const environments = yield* Environments.Environments;
  return ({ thread, environmentId, projectId, turnItemId }: typeof MoveArgsSchema.Type) =>
    inEnvironment(
      thread.environmentId,
      Effect.flatMap(ThreadApi.ThreadApi, (api) =>
        api.startThreadHandoff({
          threadId: thread.threadId,
          environmentId,
          ...(projectId === undefined ? {} : { projectId }),
          ...(turnItemId === undefined ? {} : { turnItemId }),
        }),
      ),
    ).pipe(
      Effect.tap((moved) =>
        moved.state === "departed"
          ? environments.rpc(moved.environmentId).client.pipe(
              Effect.flatMap((client) =>
                client[WS_METHODS.threadHandoffAdopt]({ threadId: moved.threadId }),
              ),
              Effect.ignore,
            )
          : Effect.void,
      ),
    );
});

/** The dialog's move, which outlasts the dialog: a failure toasts, as apps/web's does. */
export class MoveThreadToMachine extends Command.Service<MoveThreadToMachine>()(
  "thread/MoveThreadToMachine",
  { args: { ...MoveArgs, label: Schema.String, locale: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const start = yield* makeStartMove;
      const toaster = yield* Toaster;
      return ({ label, locale, ...move }) =>
        start(move).pipe(
          Effect.asVoid,
          Effect.catch((error) => {
            const description = failureText(error);
            return toaster.add({
              id: `thread-handoff:${move.thread.environmentId}:${move.thread.threadId}`,
              type: "error",
              title: messagesFor(locale)(msg`Could not move the thread to ${{ machine: label }}`),
              ...(description === null ? {} : { description }),
            });
          }),
        );
    }),
  );
}

export const HandoffRequestCardMessage = UiSchema.TaggedEnum({
  RequestedMachineSelect: { open: Schema.Boolean },
  PickedMachine: { value: Schema.String },
  RequestedProjectSelect: { open: Schema.Boolean },
  PickedProject: { value: Schema.String },
  PressedMove: {},
  PressedDecline: {},
  SucceededAnswer: {},
  /** Stored text: the server's reason, else apps/web's fallback. */
  FailedAnswer: { message: Schema.String },
});

/** The request card's Move: answers the agent's request by moving the thread. */
export class AcceptHandoffRequest extends Command.Service<AcceptHandoffRequest>()(
  "thread/AcceptHandoffRequest",
  { args: MoveArgs, success: HandoffRequestCardMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeStartMove,
      (start) => (move) =>
        start(move).pipe(
          Effect.match({
            onSuccess: () => HandoffRequestCardMessage.SucceededAnswer(),
            onFailure: (error) =>
              HandoffRequestCardMessage.FailedAnswer({
                message: failureText(error) ?? msg("The thread could not be moved."),
              }),
          }),
        ),
    ),
  );
}

/** The request card's Not now: declines the agent's request on the thread's machine. */
export class DeclineHandoffRequest extends Command.Service<DeclineHandoffRequest>()(
  "thread/DeclineHandoffRequest",
  { args: { threadId: ThreadId, turnItemId: TurnItemId }, success: HandoffRequestCardMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, turnItemId }) =>
        api.cancelThreadHandoff(threadId, turnItemId).pipe(
          Effect.match({
            onSuccess: () => HandoffRequestCardMessage.SucceededAnswer(),
            onFailure: (error) =>
              HandoffRequestCardMessage.FailedAnswer({
                message: failureText(error) ?? msg("The thread could not be moved."),
              }),
          }),
        );
    }),
  );
}

type OptionsResult = AsyncResult.AsyncResult<
  ReadonlyArray<ThreadHandoffOption>,
  { readonly message: string; readonly cause?: unknown }
>;

const optionsOf = (result: OptionsResult) =>
  Option.getOrElse(AsyncResult.value(result), (): ReadonlyArray<ThreadHandoffOption> => []);

const optionsError = (result: OptionsResult): string | null =>
  AsyncResult.isFailure(result)
    ? Option.match(AsyncResult.error(result), {
        onNone: () => null,
        onSome: (error) => failureText(error) ?? error.message,
      })
    : null;

const optionsLoading = (result: OptionsResult) =>
  Option.isNone(AsyncResult.value(result)) && !AsyncResult.isFailure(result);

const movable = (option: ThreadHandoffOption) =>
  option.reason === null || option.projectSelectionRequired === true;

const PickedProject = Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId });

interface ProjectCandidate {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

/** apps/web useHandoffProject's Select: the projects the thread could join there. */
function projectPicker<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly candidates: ReadonlyArray<ProjectCandidate>;
    readonly project: ProjectCandidate | undefined;
    readonly disabled: boolean;
    readonly onOpen: (open: boolean) => Msg;
    readonly onPick: (projectId: string) => Msg;
  },
) {
  return Select.Root(h, {
    key: options.key,
    props: {
      open: options.open,
      items: options.candidates.map((candidate) => ({
        value: candidate.id as string,
        label: candidate.title,
      })),
      value: options.project?.id ?? null,
      placeholder: m(msg("Choose a project")),
      disabled: options.disabled,
    },
    onEmit: Select.events(h, {
      onOpen: () => options.onOpen(true),
      onClose: () => options.onOpen(false),
      onPick: options.onPick,
    }),
    view: (select) =>
      h.div.class("contents").children(
        Select.Trigger(h, select, { size: "sm" }).attr("aria-label", m(msg("Choose a project"))),
        Select.Content(h, select, {
          children: options.candidates.map((candidate) =>
            Select.Item(h, select, {
              value: candidate.id,
              label: `${candidate.title} · ${candidate.workspaceRoot}`,
            }).key(candidate.id),
          ),
        }),
      ),
  });
}

/** The pick when it is one of `candidates` and still for `targetId`. */
const pickedCandidate = (
  candidates: ReadonlyArray<ProjectCandidate>,
  picked: typeof PickedProject.Type | null,
  targetId: EnvironmentId | undefined,
) =>
  candidates.find(
    (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
  );

export const ThreadHandoffDialogProps = Schema.Struct({
  thread: ScopedThreadRef,
  /** Every project this client knows: the target's are the ones a move may join. */
  projects: Schema.Array(ProjectItem),
  sourceProjectId: Schema.NullOr(ProjectId),
  machines: Schema.ReadonlyMap(EnvironmentId, EnvironmentMachineKind),
});
export type ThreadHandoffDialogProps = typeof ThreadHandoffDialogProps.Type;

export const ThreadHandoffDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** The user moved the thread; the dialog closes as the move starts. */
  RequestedMove: {
    environmentId: EnvironmentId,
    label: Schema.String,
    projectId: Schema.optional(ProjectId),
  },
  RequestedLinkSettings: {},
});

export const ThreadHandoffDialogMessage = UiSchema.TaggedEnum({
  PickedMachine: { value: Schema.String },
  RequestedProjectSelect: { open: Schema.Boolean },
  PickedProject: { value: Schema.String },
  PressedMove: {},
  PressedLinkSettings: {},
  RequestedClose: {},
});

function dialogTarget(
  props: ThreadHandoffDialogProps,
  options: ReadonlyArray<ThreadHandoffOption>,
  picked: EnvironmentId | null,
  pickedProject: typeof PickedProject.Type | null,
) {
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const synced = needsProject
    ? props.projects.filter((project) => project.environmentId === chosen.environmentId)
    : [];
  const choices = chosen?.projectChoices;
  const candidates: ReadonlyArray<ProjectCandidate> =
    needsProject && choices
      ? [...choices, ...synced.filter((project) => !choices.some(({ id }) => id === project.id))]
      : synced;
  const source = props.projects.find(
    (project) =>
      project.environmentId === props.thread.environmentId && project.id === props.sourceProjectId,
  );
  const key = source?.repositoryIdentity?.canonicalKey;
  const matches =
    key && !choices
      ? synced.filter((project) => project.repositoryIdentity?.canonicalKey === key)
      : [];
  const project =
    pickedCandidate(candidates, pickedProject, chosen?.environmentId) ??
    (matches.length === 1 ? matches[0] : undefined);
  return { chosen, needsProject, candidates, project };
}

/** apps/web ThreadHandoffDialog: "Continue on another machine". */
export const ThreadHandoffDialogNoDeps = Html.component({
  name: "ThreadHandoffDialog",
  props: ThreadHandoffDialogProps,
  model: Schema.Struct({
    picked: Schema.NullOr(EnvironmentId),
    pickedProject: Schema.NullOr(PickedProject),
    projectSelectOpen: Schema.Boolean,
  }),
  message: ThreadHandoffDialogMessage,
  events: ThreadHandoffDialogEvents,
  reads: { i18n: I18n },
  queries: {
    options: {
      query: GetThreadHandoffOptions,
      args: ({ props }) => props.thread,
      restore: false,
    },
  },
}).make({
  init: () => ({ picked: null, pickedProject: null, projectSelectOpen: false }),
  update: {
    PickedMachine: ($, { value }) =>
      $.evolve({ picked: EnvironmentId.make(value), projectSelectOpen: false }),
    RequestedProjectSelect: ($, { open }) => $.evolve({ projectSelectOpen: open }),
    PickedProject: ($, { value }) => {
      const { chosen } = dialogTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
      );
      return chosen === undefined
        ? $.model
        : $.evolve({
            pickedProject: {
              environmentId: chosen.environmentId,
              projectId: ProjectId.make(value),
            },
            projectSelectOpen: false,
          });
    },
    PressedMove: ($) => {
      const { chosen, needsProject, project } = dialogTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
      );
      if (chosen === undefined || (needsProject && project === undefined)) return $.model;
      return $.emit(
        ThreadHandoffDialogEvents.RequestedMove({
          environmentId: chosen.environmentId,
          label: chosen.label,
          ...(project === undefined ? {} : { projectId: project.id }),
        }),
      );
    },
    PressedLinkSettings: ($) => $.emit(ThreadHandoffDialogEvents.RequestedLinkSettings()),
    RequestedClose: ($) => $.emit(ThreadHandoffDialogEvents.Closed()),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const result = h.queries.options;
    const options = optionsOf(result);
    const error = optionsError(result);
    const { chosen, needsProject, candidates, project } = dialogTarget(
      h.props,
      options,
      model.picked,
      model.pickedProject,
    );
    const body = optionsLoading(result)
      ? h.p
          .class("flex items-center gap-2 text-muted-foreground text-sm")
          .children(Spinner(h, { size: 14, resolve: m }), m(msg("Asking linked machines…")))
      : error !== null
        ? h.p.attr("role", "alert").class("text-destructive text-sm").children(error)
        : options.length === 0
          ? h.p.class("text-muted-foreground text-sm").children(
              m(msg("This machine has no linked machines.")),
              " ",
              InlineButton(h, {
                onPress: ThreadHandoffDialogMessage.PressedLinkSettings(),
              })
                .class("underline")
                .children(m(msg("Link one in Settings"))),
            )
          : machineChoices(h, m, options, chosen?.environmentId ?? null, h.props.machines);
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => ThreadHandoffDialogMessage.RequestedClose() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Continue on another machine"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg(
                    "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
                  ),
                ),
              ),
            ),
            Dialog.Panel(h).children(
              body,
              needsProject &&
                candidates.length > 0 &&
                projectPicker(h, m, {
                  key: `project:${chosen?.environmentId ?? ""}`,
                  open: model.projectSelectOpen,
                  candidates,
                  project,
                  disabled: false,
                  onOpen: (open) => ThreadHandoffDialogMessage.RequestedProjectSelect({ open }),
                  onPick: (value) => ThreadHandoffDialogMessage.PickedProject({ value }),
                }),
            ),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: ThreadHandoffDialogMessage.RequestedClose(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                size: "sm",
                disabled: chosen === undefined || (needsProject && project === undefined),
                onPress: ThreadHandoffDialogMessage.PressedMove(),
              }).children(
                chosen === undefined
                  ? m(msg("Move thread"))
                  : m(msg`Move to ${{ machine: chosen.label }}`),
              ),
            ),
          ],
        }),
    });
  },
});

/** The dialog's machines: each with its icon, and why it can't take the thread when it can't. */
function machineChoices(
  h: Html.H<typeof ThreadHandoffDialogMessage.Type>,
  m: M,
  options: ReadonlyArray<ThreadHandoffOption>,
  value: EnvironmentId | null,
  machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return RadioGroup.Root(h, {
    key: "handoff-machines",
    props: {
      value,
      items: options.map((option) => ({
        value: option.environmentId as string,
        disabled: !movable(option),
      })),
    },
    onEmit: ({ value: picked }) => ThreadHandoffDialogMessage.PickedMachine({ value: picked }),
    view: (radioGroup) =>
      radioGroup
        .root(h.div.attr("data-slot", "radio-group").class("flex flex-col gap-2"))
        .attr("aria-label", m(msg("Machine to continue on")))
        .children(
          options.map((option) =>
            h.label
              .key(option.environmentId)
              .class("flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground")
              .children(
                h.span.class("mt-0.5 flex").children(
                  RadioGroup.Item(h, radioGroup, {
                    value: option.environmentId,
                    label: option.label,
                  }),
                ),
                h.span
                  .class("flex min-w-0 flex-col gap-0.5")
                  .children(
                    h.span
                      .class("flex min-w-0 items-center gap-1.5 font-medium")
                      .children(
                        MachineIcon(h, machines.get(option.environmentId) ?? "server", 14),
                        h.span.class("truncate").children(option.label),
                      ),
                    option.reason !== null &&
                      h.span.class("text-muted-foreground text-xs").children(option.reason),
                  ),
              ),
          ),
        ),
  });
}

export const ThreadHandoffDialog = ThreadHandoffDialogNoDeps.pipe(
  Component.provide(GetThreadHandoffOptions.layer),
);

export const HandoffRequestCardProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  itemId: TurnItemId,
  /** The agent's suggestion. */
  suggestedEnvironmentId: Schema.NullOr(EnvironmentId),
  suggestedProjectId: Schema.NullOr(ProjectId),
  /** False for a viewer who may not run agents on this machine. */
  canAnswer: Schema.Boolean,
});
export type HandoffRequestCardProps = typeof HandoffRequestCardProps.Type;

function cardTarget(
  props: HandoffRequestCardProps,
  options: ReadonlyArray<ThreadHandoffOption>,
  picked: EnvironmentId | null,
  pickedProject: typeof PickedProject.Type | null,
) {
  const chosen = handoffRequestTarget(options, picked ?? props.suggestedEnvironmentId);
  const suggestedProject =
    chosen !== undefined && chosen.environmentId === props.suggestedEnvironmentId
      ? props.suggestedProjectId
      : null;
  const needsProject = suggestedProject === null && chosen?.projectSelectionRequired === true;
  // The card reads no machine's project list: the server's choices are what it can offer.
  const candidates: ReadonlyArray<ProjectCandidate> = needsProject
    ? (chosen?.projectChoices ?? [])
    : [];
  const project = pickedCandidate(candidates, pickedProject, chosen?.environmentId);
  return {
    chosen,
    needsProject,
    candidates,
    projectId: project?.id ?? suggestedProject ?? undefined,
    project,
  };
}

/** apps/web HandoffRequestCard while the request waits: pick the machine and move, or decline. */
export const HandoffRequestCardNoDeps = Html.component({
  name: "HandoffRequestCard",
  props: HandoffRequestCardProps,
  model: Schema.Struct({
    picked: Schema.NullOr(EnvironmentId),
    pickedProject: Schema.NullOr(PickedProject),
    machineSelectOpen: Schema.Boolean,
    projectSelectOpen: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: HandoffRequestCardMessage,
  reads: { i18n: I18n },
  queries: {
    options: {
      query: GetThreadHandoffOptions,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
  },
}).make({
  init: () => ({
    picked: null,
    pickedProject: null,
    machineSelectOpen: false,
    projectSelectOpen: false,
    error: null,
  }),
  update: {
    RequestedMachineSelect: ($, { open }) => $.evolve({ machineSelectOpen: open }),
    PickedMachine: ($, { value }) =>
      $.evolve({ picked: EnvironmentId.make(value), machineSelectOpen: false }),
    RequestedProjectSelect: ($, { open }) => $.evolve({ projectSelectOpen: open }),
    PickedProject: ($, { value }) => {
      const { chosen } = cardTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
      );
      return chosen === undefined
        ? $.model
        : $.evolve({
            pickedProject: {
              environmentId: chosen.environmentId,
              projectId: ProjectId.make(value),
            },
            projectSelectOpen: false,
          });
    },
    PressedMove: ($) => {
      const { chosen, needsProject, projectId } = cardTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
      );
      if (chosen === undefined || (needsProject && projectId === undefined)) return $.model;
      return $.evolve({ error: null }).run(
        AcceptHandoffRequest.make({
          thread: { environmentId: $.props.environmentId, threadId: $.props.threadId },
          environmentId: chosen.environmentId,
          ...(projectId === undefined ? {} : { projectId }),
          turnItemId: $.props.itemId,
        }),
      );
    },
    PressedDecline: ($) =>
      $.evolve({ error: null }).run(
        DeclineHandoffRequest.make({ threadId: $.props.threadId, turnItemId: $.props.itemId }),
      ),
    // The request's row turns answered, which replaces this card.
    SucceededAnswer: ($) => $.model,
    FailedAnswer: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const result = h.queries.options;
    const options = optionsOf(result);
    const loadError = optionsError(result);
    const disabled =
      h.isRunning(AcceptHandoffRequest) || h.isRunning(DeclineHandoffRequest) || !h.props.canAnswer;
    const { chosen, needsProject, candidates, project, projectId } = cardTarget(
      h.props,
      options,
      model.picked,
      model.pickedProject,
    );
    const shownError = model.error === null ? loadError : m(model.error);
    return h.section
      .attr("data-v2-item-type", "handoff_request")
      .attr("aria-label", m(msg("Move this thread")))
      .class("flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4")
      .children(
        h.div
          .class("flex min-w-0 flex-col gap-1")
          .children(
            h.h3
              .class("flex items-center gap-1.5 text-sm font-medium text-foreground")
              .children(
                h.span
                  .class("flex shrink-0 text-icon-muted")
                  .children(LucideIcon(h, MonitorUp, { size: 14 })),
                m(msg("Move this thread to another machine?")),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg(
                    "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                  ),
                ),
              ),
          ),
        Select.Root(h, {
          key: "handoff-machine",
          props: {
            open: model.machineSelectOpen,
            items: options.map((option) => ({
              value: option.environmentId as string,
              label: option.label,
              disabled: !movable(option),
            })),
            value: chosen?.environmentId ?? null,
            placeholder: optionsLoading(result)
              ? m(msg("Asking linked machines…"))
              : m(msg("Choose a machine")),
            disabled: disabled || options.length === 0,
          },
          onEmit: Select.events(h, {
            onOpen: () => HandoffRequestCardMessage.RequestedMachineSelect({ open: true }),
            onClose: () => HandoffRequestCardMessage.RequestedMachineSelect({ open: false }),
            onPick: (value) => HandoffRequestCardMessage.PickedMachine({ value }),
          }),
          view: (select) =>
            h.div.class("contents").children(
              Select.Trigger(h, select, { size: "sm" }).attr(
                "aria-label",
                m(msg("Machine to continue on")),
              ),
              Select.Content(h, select, {
                children: options.map((option) =>
                  Select.Item(h, select, {
                    value: option.environmentId,
                    label: movable(option) ? option.label : `${option.label}: ${option.reason}`,
                  }).key(option.environmentId),
                ),
              }),
            ),
        }),
        needsProject &&
          candidates.length > 0 &&
          projectPicker(h, m, {
            key: `project:${chosen?.environmentId ?? ""}`,
            open: model.projectSelectOpen,
            candidates,
            project,
            disabled,
            onOpen: (open) => HandoffRequestCardMessage.RequestedProjectSelect({ open }),
            onPick: (value) => HandoffRequestCardMessage.PickedProject({ value }),
          }),
        needsProject &&
          candidates.length === 0 &&
          h.p
            .class("text-xs text-muted-foreground")
            .children(chosen?.reason ?? m(msg("No project is available on this machine."))),
        shownError !== null
          ? h.p.attr("role", "alert").class("text-xs text-destructive").children(shownError)
          : !h.props.canAnswer &&
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(msg("Only someone who can run agents on this machine can move it or decline.")),
                ),
        h.div.class("flex items-center justify-end gap-2").children(
          Button(h, {
            size: "sm",
            variant: "ghost-muted",
            disabled,
            onPress: HandoffRequestCardMessage.PressedDecline(),
          }).children(m(msg("Not now"))),
          Button(h, {
            size: "sm",
            disabled: disabled || chosen === undefined || (needsProject && projectId === undefined),
            onPress: HandoffRequestCardMessage.PressedMove(),
          }).children(m(msg("Move"))),
        ),
      );
  },
});

export const HandoffRequestCard = HandoffRequestCardNoDeps.pipe(
  Component.provide(GetThreadHandoffOptions.layer),
  Component.provide([AcceptHandoffRequest.layer, DeclineHandoffRequest.layer]),
);
