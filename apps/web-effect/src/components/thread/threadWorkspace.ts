import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadWorkspaceDestination, WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { FolderX, MessageSquareDashed } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { asText, messagesFor, storedMessages } from "../../i18n/messages.ts";
import { ProjectItem } from "../../model.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ProjectFavicons from "../../services/ProjectFavicons.ts";
import * as Environments from "../../services/Environments.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import {
  Alert,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Button,
  Dialog,
  LucideIcon,
  RadioGroup,
  SearchInput,
  Toast,
} from "../../ui/index.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { ProjectAvatar } from "../sidebar/sidebarVisuals.ts";
import { foldSearchText } from "@t3tools/shared/path";

/** What moving a thread's workspace needs from its machine: the server's support and this session's scope. */
export interface WorkspaceMoveAccess {
  readonly canMove: boolean;
  readonly scratchRoot: string | null;
}

const MOVE_SCOPES = clientRpcRequiredScopes(WS_METHODS.threadsMoveWorkspace, undefined);

/** apps/web canMoveThreadWorkspaceAtom: `threadWorkspaceMoves` and the move RPC's client scope. */
export const workspaceMoveAccess = (environmentId: EnvironmentId) =>
  Stream.unwrap(Effect.map(SidebarApi.SidebarApi, (api) => api.environmentInfo)).pipe(
    EnvironmentServices.streamInEnvironment(environmentId),
    Stream.map((info) => ({
      capable: info.threadWorkspaceMoves,
      scratchRoot: info.scratchWorkspaceRoot,
    })),
    Stream.changesWith((a, b) => a.capable === b.capable && a.scratchRoot === b.scratchRoot),
    Stream.switchMap(({ capable, scratchRoot }) =>
      Stream.fromEffect(
        capable
          ? Effect.flatMap(Environments.Environments, (environments) =>
              environments.sessionGrants(environmentId),
            ).pipe(
              Effect.map(
                (grants) =>
                  grants.authenticated &&
                  MOVE_SCOPES.every((scope) => grants.scopes.includes(scope)),
              ),
              Effect.orElseSucceed(() => false),
            )
          : Effect.succeed(false),
      ).pipe(Stream.map((canMove): WorkspaceMoveAccess => ({ canMove, scratchRoot }))),
    ),
    Stream.catchCause(() => Stream.empty),
  );

/** The connected environments where threads can move workspaces, for the thread menus. */
export const workspaceMoveEnvironments = Stream.unwrap(
  Effect.map(Environments.Environments, (environments) =>
    environments.entries.pipe(
      Stream.map((entries) => entries.map((entry) => entry.environmentId)),
      Stream.changesWith((a, b) => a.length === b.length && a.every((id, i) => id === b[i])),
      Stream.switchMap((ids) =>
        Stream.mergeAll(
          ids.map((id) =>
            workspaceMoveAccess(id).pipe(Stream.map((access) => [id, access.canMove] as const)),
          ),
          { concurrency: "unbounded" },
        ).pipe(
          Stream.mapAccum(
            () => new Map<EnvironmentId, boolean>(),
            (byId, [id, on]) => {
              const next = new Map(byId).set(id, on);
              return [next, [[...next].filter(([, enabled]) => enabled).map(([key]) => key)]];
            },
          ),
        ),
      ),
    ),
  ),
).pipe(Stream.catchCause(() => Stream.empty));

/** apps/web WorkspaceFolderPickerTarget: a thread's own folder, or its project's. */
export const WorkspaceFolderTarget = Schema.Struct({
  thread: ScopedThreadRef,
  mode: Schema.Literals(["directory", "project-directory"]),
});

export const ThreadWorkspaceMoveResult = Schema.Union([
  Schema.TaggedStruct("Moved", {}),
  /** Stored text (see `asText`): the server's reason, else apps/web's fallback. */
  Schema.TaggedStruct("Failed", { message: Schema.String }),
]);

/** apps/web projectEnvironment.moveThreadWorkspace, on the thread's own machine. */
export class MoveThreadWorkspace extends Command.Service<MoveThreadWorkspace>()(
  "thread/MoveThreadWorkspace",
  {
    args: { thread: ScopedThreadRef, target: ThreadWorkspaceDestination },
    success: ThreadWorkspaceMoveResult,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ thread, target }) =>
          inEnvironment(
            thread.environmentId,
            Effect.flatMap(SidebarApi.SidebarApi, (api) =>
              api.moveThreadWorkspace({ threadId: thread.threadId, target }),
            ),
          ).pipe(
            Effect.match({
              onSuccess: () => ({ _tag: "Moved" as const }),
              onFailure: (error) => ({
                _tag: "Failed" as const,
                message:
                  errorDisplayMessage(
                    error._tag === "ThreadWorkspaceMoveError" ? error.cause : error,
                    storedMessages,
                  ) ?? asText(msg("Could not change the workspace.")),
              }),
            }),
          ),
    ),
  );
}

/**
 * apps/web MissingWorkspaceWarning: the thread's folder is gone. Moving offers a new folder (the
 * project's, or the thread's own worktree's) or an empty one; Check again looks for it again.
 */
export function MissingWorkspaceWarning<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly path: string;
    readonly changeProject: boolean;
    readonly canMove: boolean;
    readonly checking: boolean;
    readonly onChooseFolder: Msg;
    readonly onContinueWithoutProject: Msg;
    readonly onCheck: Msg;
  },
) {
  return h.div
    .key("missing-workspace")
    .class("mx-auto w-full max-w-[46rem] py-3")
    .children(
      Alert(h, { variant: "warning", size: "sm" }).children(
        AlertLayout(h, {
          icon: LucideIcon(h, FolderX, { size: 16 }),
          alignment: "first-line",
          content: [
            AlertTitle(h).children(m(msg("Workspace folder missing"))),
            AlertDescription(h)
              .class("flex flex-col gap-2")
              .children(
                h.code.class("break-all").children(options.path),
                h.div.class("flex flex-wrap gap-1.5").children(
                  options.canMove && [
                    Button(h, { size: "xs", onPress: options.onChooseFolder })
                      .key("choose")
                      .children(
                        options.changeProject
                          ? m(msg("Change project folder"))
                          : m(msg("Choose folder")),
                      ),
                    Button(h, {
                      size: "xs",
                      variant: "outline",
                      onPress: options.onContinueWithoutProject,
                    })
                      .key("scratch")
                      .children(m(msg("Continue without project"))),
                  ],
                  Button(h, {
                    size: "xs",
                    variant: "ghost",
                    disabled: options.checking,
                    onPress: options.onCheck,
                  })
                    .key("check")
                    .children(options.checking ? m(msg("Checking…")) : m(msg("Check again"))),
                ),
              ),
          ],
        }),
      ),
    );
}

export const ThreadWorkspaceDialogProps = Schema.Struct({
  thread: ScopedThreadRef,
  mode: Schema.Literals(["project", "scratch"]),
  /** The thread's machine's projects. */
  projects: Schema.Array(ProjectItem),
  projectId: Schema.NullOr(ProjectId),
  worktreePath: Schema.NullOr(Schema.String),
  /** The destination chosen before the dialog opened, as by a drop on a project folder. */
  preselected: Schema.optional(ProjectId),
});
export type ThreadWorkspaceDialogProps = typeof ThreadWorkspaceDialogProps.Type;

const ThreadWorkspaceDialogModel = Schema.Struct({
  selection: Schema.NullOr(Schema.String),
  search: Schema.String,
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  scratchRoot: Schema.NullOr(Schema.String),
  /** Each project's icon file, by id, as the palette shows them. */
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});

const ThreadWorkspaceDialogMessage = UiSchema.TaggedEnum({
  Selected: { value: Schema.String },
  ChangedSearch: { value: Schema.String },
  PressedSubmit: {},
  RequestedCloseDialog: {},
  ReceivedScratchRoot: { root: Schema.NullOr(Schema.String) },
  ReceivedFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  Settled: { result: ThreadWorkspaceMoveResult },
});

export const ThreadWorkspaceDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const SCRATCH = "scratch";

const ThreadWorkspaceDialogDef = Html.component({
  name: "ThreadWorkspaceDialog",
  props: ThreadWorkspaceDialogProps,
  model: ThreadWorkspaceDialogModel,
  message: ThreadWorkspaceDialogMessage,
  events: ThreadWorkspaceDialogEvents,
  reads: { i18n: I18n },
});

// NFC, so a decomposed accent typed or stored still matches its composed spelling.
function destinations(
  props: ThreadWorkspaceDialogProps,
  model: { readonly scratchRoot: string | null; readonly search: string },
) {
  const current = props.projects.find((project) => project.id === props.projectId);
  const query = foldSearchText(model.search.trim());
  return {
    current,
    projects: props.projects.filter(
      (project) =>
        project.archived !== true &&
        !isScratchProject(project, model.scratchRoot) &&
        (project.id !== props.projectId || props.worktreePath !== null) &&
        (query === "" ||
          foldSearchText(project.title).includes(query) ||
          foldSearchText(project.workspaceRoot).includes(query)),
    ),
    offersScratch:
      query === "" && (current === undefined || !isScratchProject(current, model.scratchRoot)),
  };
}

/** The picked destination while it is still listed. */
function targetOf(
  props: ThreadWorkspaceDialogProps,
  model: typeof ThreadWorkspaceDialogModel.Type,
): ThreadWorkspaceDestination | null {
  if (props.mode === "scratch") return { type: "scratch" };
  const { projects, offersScratch } = destinations(props, model);
  if (offersScratch && model.selection === SCRATCH) return { type: "scratch" };
  const project = projects.find((candidate) => candidate.id === model.selection);
  return project === undefined ? null : { type: "project", projectId: project.id };
}

/** apps/web ThreadWorkspaceDialog: Move to project… and Continue without project. */
export const ThreadWorkspaceDialogNoDeps = ThreadWorkspaceDialogDef.make({
  init: ({ props }) => ({
    selection: props.preselected ?? null,
    search: "",
    pending: false,
    error: null,
    scratchRoot: null,
    favicons: {},
  }),
  update: {
    Selected: ($, { value }) => $.evolve({ selection: value }),
    ChangedSearch: ($, { value }) => $.evolve({ search: value }),
    PressedSubmit: ($) => {
      const target = targetOf($.props, $.model);
      if (target === null || $.model.pending) return $.model;
      return $.evolve({ pending: true, error: null }).run(
        MoveThreadWorkspace.make({ thread: $.props.thread, target }).pipe(
          Command.map((result) => ThreadWorkspaceDialogMessage.Settled({ result })),
        ),
      );
    },
    RequestedCloseDialog: ($) =>
      $.model.pending ? $.model : $.emit(ThreadWorkspaceDialogEvents.RequestedClose()),
    ReceivedScratchRoot: ($, { root }) => $.evolve({ scratchRoot: root }),
    ReceivedFavicons: ($, { favicons }) => $.evolve({ favicons }),
    Settled: ($, { result }) => {
      if (result._tag === "Failed") return $.evolve({ pending: false, error: result.message });
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ pending: false })
        .send(
          Toast.Owner,
          Toast.add({
            id: "thread-workspace",
            variant: "success",
            title: m(msg("Thread workspace updated")),
          }),
        )
        .emit(ThreadWorkspaceDialogEvents.RequestedClose());
    },
  },
  subscriptions: ({ props }) => [
    Subscription.make("scratchRoot", props.thread.environmentId, (environmentId) =>
      workspaceMoveAccess(environmentId).pipe(
        Stream.map((access) =>
          ThreadWorkspaceDialogMessage.ReceivedScratchRoot({ root: access.scratchRoot }),
        ),
      ),
    ),
    Subscription.make(
      "favicons",
      props.projects.map((p) => `${p.environmentId}:${p.id}:${p.workspaceRoot}`),
      () =>
        Stream.unwrap(
          // Optional: hosts without the favicon service (play tests) show monograms.
          Effect.map(Effect.serviceOption(ProjectFavicons.ProjectFavicons), (service) =>
            Option.match(service, {
              onNone: () => Stream.empty,
              onSome: (favicons) =>
                favicons
                  .stream(
                    props.projects.map((p) => ({
                      id: p.id,
                      environmentId: p.environmentId,
                      cwd: p.workspaceRoot,
                      faviconPath: p.faviconPath ?? null,
                    })),
                  )
                  .pipe(
                    Stream.map((found) =>
                      ThreadWorkspaceDialogMessage.ReceivedFavicons({ favicons: found }),
                    ),
                  ),
            }),
          ),
        ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const scratch = h.props.mode === "scratch";
    const { current, projects, offersScratch } = destinations(h.props, model);
    const target = targetOf(h.props, model);
    const searchLabel = m(msg("Search projects"));
    const source = h.props.worktreePath ?? current?.workspaceRoot ?? null;
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, {
        onClose: () => ThreadWorkspaceDialogMessage.RequestedCloseDialog(),
      }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          resolve: m,
          showClose: !model.pending,
          capHeight: true,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(
                scratch ? m(msg("Continue without project")) : m(msg("Move thread to project")),
              ),
              Dialog.Description(h, dialog).children(
                scratch
                  ? m(
                      msg(
                        "This thread will continue in an empty folder. Its conversation stays here.",
                      ),
                    )
                  : m(
                      msg(
                        "The conversation stays with the thread. Files stay in their current folder.",
                      ),
                    ),
              ),
              !scratch &&
                SearchInput(h, {
                  value: model.search,
                  onUpdate: (value) => ThreadWorkspaceDialogMessage.ChangedSearch({ value }),
                  label: searchLabel,
                  placeholder: searchLabel,
                  disabled: model.pending,
                  autoFocus: true,
                  clearOnEscape: true,
                  resolve: m,
                }),
            ),
            Dialog.Panel(h).children(
              !scratch &&
                source !== null &&
                h.div
                  .class("space-y-1 text-sm")
                  .children(
                    h.div.class("font-medium").children(m(msg("Current folder"))),
                    h.code.class("block break-all text-xs text-muted-foreground").children(source),
                  ),
              !scratch &&
                (projects.length > 0 || offersScratch) &&
                RadioGroup.List(h, {
                  key: "destination",
                  label: m(msg("Destination project")),
                  value: target === null ? null : model.selection,
                  disabled: model.pending,
                  options: [
                    ...projects.map((project) => ({
                      value: project.id as string,
                      label: project.title,
                      description: project.workspaceRoot,
                      icon: ProjectAvatar(h, {
                        title: project.title,
                        icon: project.icon ?? null,
                        faviconUrl: model.favicons[project.id] ?? null,
                      }),
                    })),
                    ...(offersScratch
                      ? [
                          {
                            value: SCRATCH,
                            label: m(msg("No project")),
                            icon: LucideIcon(h, MessageSquareDashed, { size: 16 }).attr(
                              "class",
                              "size-4 shrink-0 text-icon-muted",
                            ),
                          },
                        ]
                      : []),
                  ],
                  onChange: (value) => ThreadWorkspaceDialogMessage.Selected({ value }),
                }),
              !scratch &&
                projects.length === 0 &&
                !offersScratch &&
                h.p
                  .attr("role", "status")
                  .class("text-sm text-muted-foreground")
                  .children(m(msg("No matching projects."))),
              model.error !== null &&
                h.p
                  .attr("role", "alert")
                  .class("text-sm text-destructive")
                  .children(m(model.error)),
            ),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                disabled: model.pending,
                onPress: ThreadWorkspaceDialogMessage.RequestedCloseDialog(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                disabled: model.pending || target === null,
                onPress: ThreadWorkspaceDialogMessage.PressedSubmit(),
              }).children(
                model.pending
                  ? m(msg("Saving…"))
                  : scratch
                    ? m(msg("Continue"))
                    : m(msg("Move thread")),
              ),
            ),
          ],
        }),
    });
  },
});

export const ThreadWorkspaceDialog = ThreadWorkspaceDialogNoDeps.pipe(
  Component.provide(MoveThreadWorkspace.layer),
);
