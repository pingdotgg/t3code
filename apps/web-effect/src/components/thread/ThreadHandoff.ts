import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffOptionUnanswered,
  handoffRequestTarget,
} from "@t3tools/client-runtime/handoff-request";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS, type ThreadHandoffOption } from "@t3tools/contracts/rpc";
import { resolveEnvironmentMachineKind, type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { MonitorUp } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProjectItem, type ShellState } from "../../model.ts";
import {
  GetHandoffLinkCandidates,
  HandoffLinkCandidate,
} from "../../queries/GetHandoffLinkCandidates.ts";
import { GetSourceControlWriteAccess } from "../../queries/GetSourceControlWriteAccess.ts";
import { GetThreadHandoffOptions } from "../../queries/GetThreadHandoffOptions.ts";
import { ListIgnoredFiles } from "../../queries/ListIgnoredFiles.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import * as Environments from "../../services/Environments.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import {
  Button,
  Dialog,
  InlineButton,
  LucideIcon,
  NativeSelect,
  RadioGroup,
  Select,
  Spinner,
} from "../../ui/index.ts";
import { Toaster } from "../../ui/Toaster.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { AGENTS_ACCESS_LEVELS } from "../settings/AgentsScopes.ts";
import {
  AddProjectToMachineDialog,
  type AddProjectTarget,
  StartCloneToMachine,
} from "../newThread/AddProjectToMachineDialog.ts";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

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
  ChangedAccess: { access: AuthMcpClientAccess },
  PressedMove: {},
  ClosedCloneDialog: {},
  ClonedProject: { projectId: ProjectId },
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

/** Asks each machine again whether it can take the thread, as apps/web's `targets.refresh()`. */
export class RefreshHandoffOptions extends Command.Service<RefreshHandoffOptions>()(
  "thread/RefreshHandoffOptions",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Component.Noop,
    invalidates: (thread) => [GetThreadHandoffOptions.entry(thread)],
  },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

/**
 * apps/web PendingHandoffRequest's linkAndMove: links the thread's environment to a machine this
 * client is connected to, with a code minted there, then moves the thread there.
 */
export class LinkAndAcceptHandoffRequest extends Command.Service<LinkAndAcceptHandoffRequest>()(
  "thread/LinkAndAcceptHandoffRequest",
  {
    args: { ...MoveArgs, machine: HandoffLinkCandidate, access: AuthMcpClientAccess },
    success: HandoffRequestCardMessage,
    invalidates: ({ thread }) => [
      GetThreadHandoffOptions.entry(thread),
      GetHandoffLinkCandidates.entry({ environmentId: thread.environmentId }),
    ],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const start = yield* makeStartMove;
      const connect = yield* T3Connect.T3Connect;
      const environments = yield* Environments.Environments;
      return ({ machine, access, ...move }) => {
        const [url, ...alternateUrls] = machine.urls;
        const linkFailed = (cause: unknown) =>
          HandoffRequestCardMessage.FailedAnswer({ message: linkRequestFailureMessage(cause) });
        if (url === undefined) return Effect.succeed(linkFailed(null));
        return connect.mintPeerPairingCode(machine.environmentId, access).pipe(
          Effect.flatMap((pairingCode) =>
            environments.rpc(move.thread.environmentId).client.pipe(
              Effect.flatMap((client) =>
                client[WS_METHODS.peerLinksLink]({
                  url,
                  ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
                  pairingCode,
                  access,
                  expectedEnvironmentId: machine.environmentId,
                  expectedLabel: machine.label,
                }),
              ),
            ),
          ),
          Effect.matchEffect({
            onFailure: (cause) => Effect.succeed(linkFailed(cause)),
            onSuccess: () =>
              start(move).pipe(
                Effect.match({
                  onSuccess: () => HandoffRequestCardMessage.SucceededAnswer(),
                  onFailure: (error) =>
                    HandoffRequestCardMessage.FailedAnswer({
                      message: failureText(error) ?? msg("The thread could not be moved."),
                    }),
                }),
              ),
          }),
        );
      };
    }),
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

/**
 * client-runtime's handoffTargetProjects: the projects on `targetId` that can receive a Git
 * checkout. Its No project folder, under `scratchRoot`, is not a repository.
 */
const handoffTargetProjects = (
  projects: ReadonlyArray<ProjectItem>,
  targetId: EnvironmentId | undefined,
  scratchRoot: string | null | undefined,
) =>
  projects.filter(
    (project) => project.environmentId === targetId && !isScratchProject(project, scratchRoot),
  );

/**
 * apps/web useHandoffProject: the project the thread joins on `targetId`, the ones to pick from,
 * and whether the thread's project can be cloned there instead (useAddProjectTargets: a machine
 * without that repository, which this session may clone on).
 */
function handoffProject(input: {
  readonly needsProject: boolean;
  readonly targetId: EnvironmentId | undefined;
  /** The projects this client knows on the target. */
  readonly targetProjects: ReadonlyArray<ProjectItem>;
  readonly source: ProjectItem | undefined;
  readonly choices: ReadonlyArray<ProjectCandidate> | undefined;
  readonly picked: typeof PickedProject.Type | null;
  readonly canClone: boolean;
}) {
  const { choices, source, targetId } = input;
  const synced = input.needsProject ? input.targetProjects : [];
  const candidates: ReadonlyArray<ProjectCandidate> =
    input.needsProject && choices
      ? [...choices, ...synced.filter((project) => !choices.some(({ id }) => id === project.id))]
      : synced;
  const identity = source?.repositoryIdentity;
  const sameRepository = identity
    ? projectsWithRepository(
        synced.map((project) => ({
          project,
          repositoryIdentity: project.repositoryIdentity,
          archivedAt: project.archived === true ? "archived" : null,
        })),
        identity,
      ).map(({ project }) => project)
    : [];
  const matches = choices ? [] : sameRepository;
  const project =
    pickedCandidate(candidates, input.picked, targetId) ??
    (matches.length === 1 ? matches[0] : undefined);
  const clone =
    input.needsProject &&
    project === undefined &&
    input.canClone &&
    source !== undefined &&
    targetId !== undefined &&
    targetId !== source.environmentId &&
    Boolean(source.repositoryIdentity?.locator.remoteUrl) &&
    sameRepository.length === 0;
  return { candidates, project, clone };
}

export const ThreadHandoffDialogProps = Schema.Struct({
  thread: ScopedThreadRef,
  /** Every project this client knows: the target's are the ones a move may join. */
  projects: Schema.Array(ProjectItem),
  sourceProjectId: Schema.NullOr(ProjectId),
  machines: Schema.ReadonlyMap(EnvironmentId, EnvironmentMachineKind),
  /** Each machine's No project folder, which a moved Git thread cannot join. */
  scratchRoots: Schema.ReadonlyMap(EnvironmentId, Schema.String),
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
  ClosedCloneDialog: {},
  ClonedProject: { projectId: ProjectId },
});

const sourceProjectOf = (props: ThreadHandoffDialogProps) =>
  props.projects.find(
    (project) =>
      project.environmentId === props.thread.environmentId && project.id === props.sourceProjectId,
  );

function dialogTarget(
  props: ThreadHandoffDialogProps,
  options: ReadonlyArray<ThreadHandoffOption>,
  picked: EnvironmentId | null,
  pickedProject: typeof PickedProject.Type | null,
  writable: ReadonlyArray<EnvironmentId>,
) {
  const chosen = defaultHandoffTarget(options, picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const targetId = chosen?.environmentId;
  return {
    chosen,
    needsProject,
    ...handoffProject({
      needsProject,
      targetId,
      targetProjects: handoffTargetProjects(
        props.projects,
        targetId,
        targetId === undefined ? undefined : props.scratchRoots.get(targetId),
      ),
      source: sourceProjectOf(props),
      choices: chosen?.projectChoices,
      picked: pickedProject,
      // A machine's kind comes from its server config, which a clone target must have sent.
      canClone:
        targetId !== undefined && props.machines.has(targetId) && writable.includes(targetId),
    }),
  };
}

const writableOf = (result: AsyncResult.AsyncResult<ReadonlyArray<EnvironmentId>, unknown>) =>
  Option.getOrElse(AsyncResult.value(result), (): ReadonlyArray<EnvironmentId> => []);

/** apps/web ThreadHandoffDialog: "Continue on another machine". */
export const ThreadHandoffDialogNoDeps = Html.component({
  name: "ThreadHandoffDialog",
  props: ThreadHandoffDialogProps,
  model: Schema.Struct({
    picked: Schema.NullOr(EnvironmentId),
    pickedProject: Schema.NullOr(PickedProject),
    projectSelectOpen: Schema.Boolean,
    /** apps/web openAddProjectToMachine: the clone dialog is open for the chosen machine. */
    cloning: Schema.Boolean,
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
    cloneAccess: {
      query: GetSourceControlWriteAccess,
      args: ({ props, model, queries }) => {
        const { chosen, needsProject } = dialogTarget(
          props,
          optionsOf(queries.options),
          model.picked,
          model.pickedProject,
          [],
        );
        return needsProject && chosen !== undefined
          ? { environmentIds: [chosen.environmentId] }
          : undefined;
      },
      restore: false,
    },
  },
}).make({
  init: () => ({ picked: null, pickedProject: null, projectSelectOpen: false, cloning: false }),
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
        [],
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
      const { chosen, needsProject, project, clone } = dialogTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
        writableOf($.queries.cloneAccess),
      );
      if (chosen === undefined) return $.model;
      if (clone) return $.evolve({ cloning: true });
      if (needsProject && project === undefined) return $.model;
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
    ClosedCloneDialog: ($) => $.evolve({ cloning: false }),
    ClonedProject: ($, { projectId }) => {
      const { chosen } = dialogTarget(
        $.props,
        optionsOf($.queries.options),
        $.model.picked,
        $.model.pickedProject,
        [],
      );
      return chosen === undefined
        ? $.evolve({ cloning: false })
        : $.evolve({ cloning: false }).emit(
            ThreadHandoffDialogEvents.RequestedMove({
              environmentId: chosen.environmentId,
              label: chosen.label,
              projectId,
            }),
          );
    },
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const result = h.queries.options;
    const options = optionsOf(result);
    const error = optionsError(result);
    const { chosen, needsProject, candidates, project, clone } = dialogTarget(
      h.props,
      options,
      model.picked,
      model.pickedProject,
      writableOf(h.queries.cloneAccess),
    );
    const source = sourceProjectOf(h.props);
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
                disabled: chosen === undefined || (needsProject && project === undefined && !clone),
                onPress: ThreadHandoffDialogMessage.PressedMove(),
              }).children(
                clone
                  ? m(msg("Add project and move"))
                  : chosen === undefined
                    ? m(msg("Move thread"))
                    : m(msg`Move to ${{ machine: chosen.label }}`),
              ),
            ),
            model.cloning &&
              chosen !== undefined &&
              source !== undefined &&
              cloneDialog(h, {
                source,
                sourceMachine: h.props.machines.get(source.environmentId) ?? "server",
                target: {
                  environmentId: chosen.environmentId,
                  label: chosen.label,
                  machine: h.props.machines.get(chosen.environmentId) ?? "server",
                },
                onClose: () => ThreadHandoffDialogMessage.ClosedCloneDialog(),
                onReady: (projectId) => ThreadHandoffDialogMessage.ClonedProject({ projectId }),
              }),
          ],
        }),
    });
  },
});

/**
 * apps/web openAddProjectToMachine with `onReady`: clones the thread's project onto the one
 * machine the move goes to, and hands back the project once it is ready there.
 */
function cloneDialog<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly source: ProjectItem;
    readonly sourceMachine: EnvironmentMachineKind;
    readonly target: AddProjectTarget;
    readonly onClose: () => Msg;
    readonly onReady: (projectId: ProjectId) => Msg;
  },
) {
  return AddProjectToMachineDialog(h, {
    key: `handoff-clone:${options.target.environmentId}:${options.source.id}`,
    props: {
      project: options.source,
      sourceLabel: null,
      sourceMachine: options.sourceMachine,
      targets: [options.target],
      initialTargetId: options.target.environmentId,
      waitUntilReady: true,
    },
    onEmit: (event) =>
      event._tag === "Ready" ? options.onReady(event.project.projectId) : options.onClose(),
  });
}

/** What the clone dialog reads and runs, for a component that hosts it. */
const cloneDialogLayers = [
  StartCloneToMachine.layer,
  ListIgnoredFiles.layer,
  LiveServerConfig.layer,
] as const;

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
  Component.provide([
    GetThreadHandoffOptions.layer,
    GetSourceControlWriteAccess.layer,
    ...cloneDialogLayers,
  ]),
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

const HandoffRequestCardModel = Schema.Struct({
  picked: Schema.NullOr(EnvironmentId),
  pickedProject: Schema.NullOr(PickedProject),
  machineSelectOpen: Schema.Boolean,
  projectSelectOpen: Schema.Boolean,
  /** What a link made by "Link and move" lets agents here do there. */
  access: AuthMcpClientAccess,
  /** apps/web openAddProjectToMachine: the clone dialog is open for the chosen machine. */
  cloning: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type HandoffRequestCardModel = typeof HandoffRequestCardModel.Type;

interface CardQueries {
  readonly options: OptionsResult;
  readonly links: AsyncResult.AsyncResult<ReadonlyArray<HandoffLinkCandidate>, unknown>;
  readonly sourceShell: AsyncResult.AsyncResult<ShellState, unknown>;
  readonly targetShell: AsyncResult.AsyncResult<ShellState, unknown>;
  readonly cloneAccess: AsyncResult.AsyncResult<ReadonlyArray<EnvironmentId>, unknown>;
  readonly targetConfig: AsyncResult.AsyncResult<ServerConfig, unknown>;
}

/**
 * apps/web PendingHandoffRequest's target: the user's pick or the agent's suggestion, among the
 * linked machines that can take the thread and the connected ones it could link first.
 */
function cardMachine(
  props: HandoffRequestCardProps,
  model: Pick<HandoffRequestCardModel, "picked">,
  queries: Pick<CardQueries, "options" | "links">,
) {
  const options = optionsOf(queries.options);
  const linkable = AsyncResult.isSuccess(queries.options)
    ? Option.getOrElse(
        AsyncResult.value(queries.links),
        (): ReadonlyArray<HandoffLinkCandidate> => [],
      ).filter(
        (machine) => !options.some((option) => option.environmentId === machine.environmentId),
      )
    : [];
  const wanted = model.picked ?? props.suggestedEnvironmentId;
  const toLink = linkable.find((machine) => machine.environmentId === wanted);
  const chosen = toLink === undefined ? handoffRequestTarget(options, wanted) : undefined;
  const target = toLink ?? chosen;
  const suggestedProject =
    target !== undefined && target.environmentId === props.suggestedEnvironmentId
      ? props.suggestedProjectId
      : null;
  const needsProject =
    suggestedProject === null &&
    (toLink !== undefined || chosen?.projectSelectionRequired === true);
  return { options, linkable, toLink, chosen, target, suggestedProject, needsProject };
}

function cardTarget(
  props: HandoffRequestCardProps,
  model: HandoffRequestCardModel,
  queries: CardQueries,
) {
  const machine = cardMachine(props, model, queries);
  const targetId = machine.target?.environmentId;
  const shell = Option.getOrUndefined(AsyncResult.value(queries.sourceShell));
  const thread = shell?.threads.find((candidate) => candidate.id === props.threadId);
  const source =
    thread === undefined
      ? undefined
      : shell?.projects.find((project) => project.id === thread.projectId);
  const targetShell = Option.getOrUndefined(AsyncResult.value(queries.targetShell));
  const targetConfig = Option.getOrUndefined(AsyncResult.value(queries.targetConfig));
  const projects = handoffProject({
    needsProject: machine.needsProject,
    targetId,
    targetProjects: handoffTargetProjects(
      targetShell?.projects ?? [],
      targetId,
      targetConfig?.scratchWorkspaceRoot,
    ),
    source,
    choices: machine.chosen?.projectChoices,
    picked: model.pickedProject,
    canClone:
      targetId !== undefined &&
      targetConfig !== undefined &&
      writableOf(queries.cloneAccess).includes(targetId),
  });
  return {
    ...machine,
    ...projects,
    source,
    targetMachine:
      targetConfig === undefined ? "server" : resolveEnvironmentMachineKind(targetConfig),
    projectId: projects.project?.id ?? machine.suggestedProject ?? undefined,
  };
}

/** apps/web PendingHandoffRequest's moveToTarget: link first when the machine isn't linked yet. */
function moveToTarget(
  $: {
    readonly props: HandoffRequestCardProps;
    readonly model: HandoffRequestCardModel;
  },
  target: Pick<ReturnType<typeof cardMachine>, "toLink" | "chosen">,
  projectId: ProjectId | undefined,
) {
  const move = {
    thread: { environmentId: $.props.environmentId, threadId: $.props.threadId },
    ...(projectId === undefined ? {} : { projectId }),
    turnItemId: $.props.itemId,
  };
  if (target.toLink !== undefined) {
    return LinkAndAcceptHandoffRequest.make({
      ...move,
      environmentId: target.toLink.environmentId,
      machine: target.toLink,
      access: $.model.access,
    });
  }
  return target.chosen === undefined
    ? null
    : AcceptHandoffRequest.make({ ...move, environmentId: target.chosen.environmentId });
}

/** apps/web LinkAccessPicker `forWriting`: a link made to send work over cannot be read-only. */
function linkAccessPicker(
  h: Html.H<typeof HandoffRequestCardMessage.Type>,
  m: M,
  access: AuthMcpClientAccess,
  disabled: boolean,
) {
  const selected = AGENTS_ACCESS_LEVELS.find((level) => level.access === access);
  return h.div.class("space-y-1.5").children(
    h.span.class("block text-xs font-medium").children(m(msg("What agents here may do there"))),
    NativeSelect(h, {
      label: m(msg("What agents here may do there")),
      value: access,
      size: "sm",
      disabled,
      options: AGENTS_ACCESS_LEVELS.filter((level) => level.access !== "read-only").map(
        (level) => ({ value: level.access, label: m(level.label) }),
      ),
      onChange: (value) => HandoffRequestCardMessage.ChangedAccess({ access: value }),
    }),
    h.p
      .class("text-xs text-muted-foreground")
      .children(
        `${selected === undefined ? "" : m(selected.description)} ${m(
          msg(
            "An agent never gets more access there than its own mode here. Below full access, it can change only threads this link started, not that machine's own threads, projects or settings.",
          ),
        )}`,
      ),
  );
}

/** apps/web HandoffRequestCard while the request waits: pick the machine and move, or decline. */
export const HandoffRequestCardNoDeps = Html.component({
  name: "HandoffRequestCard",
  props: HandoffRequestCardProps,
  model: HandoffRequestCardModel,
  message: HandoffRequestCardMessage,
  reads: { i18n: I18n },
  queries: {
    options: {
      query: GetThreadHandoffOptions,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    links: {
      query: GetHandoffLinkCandidates,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    // apps/web useHandoffProject reads the thread's project and the target's projects.
    sourceShell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    targetShell: {
      query: LiveShells,
      args: ({ props, model, queries }) => {
        const { target, needsProject } = cardMachine(props, model, queries);
        return needsProject && target !== undefined
          ? { environmentId: target.environmentId }
          : undefined;
      },
      restore: false,
      dropPrevious: true,
    },
    cloneAccess: {
      query: GetSourceControlWriteAccess,
      args: ({ props, model, queries }) => {
        const { target, needsProject } = cardMachine(props, model, queries);
        return needsProject && target !== undefined
          ? { environmentIds: [target.environmentId] }
          : undefined;
      },
      restore: false,
    },
    targetConfig: {
      query: LiveServerConfig,
      args: ({ props, model, queries }) => {
        const { target, needsProject } = cardMachine(props, model, queries);
        return needsProject && target !== undefined
          ? { environmentId: target.environmentId }
          : undefined;
      },
      restore: false,
      dropPrevious: true,
    },
    sourceConfig: {
      query: LiveServerConfig,
      args: ({ props, model }) =>
        model.cloning ? { environmentId: props.environmentId } : undefined,
      restore: false,
    },
  },
}).make({
  init: () => ({
    picked: null,
    pickedProject: null,
    machineSelectOpen: false,
    projectSelectOpen: false,
    access: HANDOFF_LINK_DEFAULT_ACCESS,
    cloning: false,
    error: null,
  }),
  update: {
    RequestedMachineSelect: ($, { open }) => {
      const opened = $.evolve({ machineSelectOpen: open });
      // A machine that only missed its probe may answer now: opening the picker asks again.
      return open &&
        !AsyncResult.isWaiting($.queries.options) &&
        optionsOf($.queries.options).some(handoffOptionUnanswered)
        ? opened.run(
            RefreshHandoffOptions.make({
              environmentId: $.props.environmentId,
              threadId: $.props.threadId,
            }),
          )
        : opened;
    },
    PickedMachine: ($, { value }) =>
      $.evolve({ picked: EnvironmentId.make(value), machineSelectOpen: false }),
    RequestedProjectSelect: ($, { open }) => $.evolve({ projectSelectOpen: open }),
    PickedProject: ($, { value }) => {
      const { target } = cardMachine($.props, $.model, $.queries);
      return target === undefined
        ? $.model
        : $.evolve({
            pickedProject: {
              environmentId: target.environmentId,
              projectId: ProjectId.make(value),
            },
            projectSelectOpen: false,
          });
    },
    ChangedAccess: ($, { access }) => $.evolve({ access }),
    PressedMove: ($) => {
      const target = cardTarget($.props, $.model, $.queries);
      if (target.target === undefined) return $.model;
      if (target.clone) return $.evolve({ cloning: true, error: null });
      if (target.needsProject && target.projectId === undefined) return $.model;
      const command = moveToTarget($, target, target.projectId);
      return command === null ? $.model : $.evolve({ error: null }).run(command);
    },
    ClosedCloneDialog: ($) => $.evolve({ cloning: false }),
    ClonedProject: ($, { projectId }) => {
      const command = moveToTarget($, cardMachine($.props, $.model, $.queries), projectId);
      return command === null
        ? $.evolve({ cloning: false })
        : $.evolve({ cloning: false, error: null }).run(command);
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
    const loadError = optionsError(result);
    const disabled =
      h.isRunning(AcceptHandoffRequest) ||
      h.isRunning(LinkAndAcceptHandoffRequest) ||
      h.isRunning(DeclineHandoffRequest) ||
      !h.props.canAnswer;
    const state = cardTarget(h.props, model, h.queries);
    const { options, linkable, toLink, chosen, target, needsProject, candidates, project } = state;
    const shownError = model.error === null ? loadError : m(model.error);
    const sourceConfig = Option.getOrUndefined(AsyncResult.value(h.queries.sourceConfig));
    return h.section
      .attr("data-v2-item-type", "handoff_request")
      .attr("aria-label", m(msg("Move this thread")))
      .class("flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1")
      .children(
        h.div
          .class("flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1")
          .children(
            h.span
              .class("flex shrink-0 text-icon-muted")
              .children(LucideIcon(h, MonitorUp, { size: 16 })),
            h.h3
              .class("min-w-0 flex-1 text-sm font-medium text-foreground")
              .children(m(msg("Move this thread to another machine?"))),
          ),
        h.div
          .attr("data-handoff-move", "")
          .class(
            "flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5",
          )
          .children(
            h.p
              .class("min-w-0 px-1 text-xs text-muted-foreground")
              .children(
                m(
                  msg(
                    "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                  ),
                ),
              ),
            Select.Root(h, {
              key: "handoff-machine",
              props: {
                open: model.machineSelectOpen,
                items: [
                  ...options.map((option) => ({
                    value: option.environmentId as string,
                    label: option.label,
                    disabled: !movable(option),
                  })),
                  ...linkable.map((machine) => ({
                    value: machine.environmentId as string,
                    label: machine.label,
                  })),
                ],
                value: target?.environmentId ?? null,
                placeholder: optionsLoading(result)
                  ? m(msg("Asking linked machines…"))
                  : m(msg("Choose a machine")),
                disabled: disabled || (options.length === 0 && linkable.length === 0),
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
                    children: [
                      ...options.map((option) =>
                        Select.Item(h, select, {
                          value: option.environmentId,
                          label: movable(option)
                            ? option.label
                            : `${option.label}: ${option.reason}`,
                        }).key(option.environmentId),
                      ),
                      ...linkable.map((machine) =>
                        Select.Item(h, select, {
                          value: machine.environmentId,
                          label: m(msg`${{ machine: machine.label }} (not linked yet)`),
                        }).key(machine.environmentId),
                      ),
                    ],
                  }),
                ),
            }),
            toLink !== undefined &&
              h.div
                .class("flex min-w-0 flex-col gap-2")
                .children(
                  h.p
                    .class("px-1 text-xs text-muted-foreground")
                    .children(
                      m(
                        msg`This machine is not linked to ${{ machine: toLink.label }} yet. Moving the thread links them first, with a code this device creates there. Choose what agents here may do there.`,
                      ),
                    ),
                  linkAccessPicker(h, m, model.access, disabled),
                ),
            needsProject &&
              candidates.length > 0 &&
              projectPicker(h, m, {
                key: `project:${target?.environmentId ?? ""}`,
                open: model.projectSelectOpen,
                candidates,
                project,
                disabled,
                onOpen: (open) => HandoffRequestCardMessage.RequestedProjectSelect({ open }),
                onPick: (value) => HandoffRequestCardMessage.PickedProject({ value }),
              }),
            needsProject &&
              candidates.length === 0 &&
              !state.clone &&
              h.p
                .class("px-1 text-xs text-muted-foreground")
                .children(chosen?.reason ?? m(msg("No project is available on this machine."))),
            shownError !== null
              ? h.p
                  .attr("role", "alert")
                  .class("px-1 text-xs text-destructive")
                  .children(shownError)
              : !h.props.canAnswer &&
                  h.p
                    .class("px-1 text-xs text-muted-foreground")
                    .children(
                      m(
                        msg(
                          "Only someone who can run agents on this machine can move it or decline.",
                        ),
                      ),
                    ),
            h.div.class("flex flex-wrap items-center justify-end gap-1").children(
              Button(h, {
                disabled:
                  disabled ||
                  target === undefined ||
                  (needsProject && state.projectId === undefined && !state.clone),
                onPress: HandoffRequestCardMessage.PressedMove(),
              }).children(
                state.clone
                  ? m(msg("Add project and move"))
                  : toLink === undefined
                    ? m(msg("Move"))
                    : m(msg("Link and move")),
              ),
              Button(h, {
                variant: "ghost-muted",
                disabled,
                onPress: HandoffRequestCardMessage.PressedDecline(),
              }).children(m(msg("Not now"))),
            ),
          ),
        model.cloning &&
          target !== undefined &&
          state.source !== undefined &&
          cloneDialog(h, {
            source: state.source,
            sourceMachine:
              sourceConfig === undefined ? "server" : resolveEnvironmentMachineKind(sourceConfig),
            target: {
              environmentId: target.environmentId,
              label: target.label,
              machine: state.targetMachine,
            },
            onClose: () => HandoffRequestCardMessage.ClosedCloneDialog(),
            onReady: (projectId) => HandoffRequestCardMessage.ClonedProject({ projectId }),
          }),
      );
  },
});

export const HandoffRequestCard = HandoffRequestCardNoDeps.pipe(
  Component.provide([
    GetThreadHandoffOptions.layer,
    GetHandoffLinkCandidates.layer,
    LiveShells.layer,
    GetSourceControlWriteAccess.layer,
    ...cloneDialogLayers,
  ]),
  Component.provide([
    AcceptHandoffRequest.layer,
    LinkAndAcceptHandoffRequest.layer,
    DeclineHandoffRequest.layer,
    RefreshHandoffOptions.layer,
  ]),
);
