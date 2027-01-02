import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadWorkspaceDestination, WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { FolderX } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { asText, messagesFor, storedMessages } from "../../i18n/messages.ts";
import { ProjectItem } from "../../model.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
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
  Toast,
} from "../../ui/index.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";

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

/** apps/web ThreadProjectPicker's request: the thread, where it is, and its machine's projects. */
export const MoveThreadTarget = Schema.Struct({
  thread: ScopedThreadRef,
  projectId: Schema.NullOr(ProjectId),
  worktreePath: Schema.NullOr(Schema.String),
  /** Listed first, set when the thread was dropped on a project folder. */
  droppedOn: Schema.optional(ProjectId),
  projects: Schema.Array(ProjectItem),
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

export const ThreadWorkspaceDialogProps = Schema.Struct({ thread: ScopedThreadRef });
export type ThreadWorkspaceDialogProps = typeof ThreadWorkspaceDialogProps.Type;

const ThreadWorkspaceDialogModel = Schema.Struct({
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const ThreadWorkspaceDialogMessage = UiSchema.TaggedEnum({
  PressedSubmit: {},
  RequestedCloseDialog: {},
  Settled: { result: ThreadWorkspaceMoveResult },
});

export const ThreadWorkspaceDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const ThreadWorkspaceDialogDef = Html.component({
  name: "ThreadWorkspaceDialog",
  props: ThreadWorkspaceDialogProps,
  model: ThreadWorkspaceDialogModel,
  message: ThreadWorkspaceDialogMessage,
  events: ThreadWorkspaceDialogEvents,
  reads: { i18n: I18n },
});

/** apps/web ContinueWithoutProjectDialog: the thread continues in an empty folder. */
export const ThreadWorkspaceDialogNoDeps = ThreadWorkspaceDialogDef.make({
  init: () => ({ pending: false, error: null }),
  update: {
    PressedSubmit: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, error: null }).run(
            MoveThreadWorkspace.make({ thread: $.props.thread, target: { type: "scratch" } }).pipe(
              Command.map((result) => ThreadWorkspaceDialogMessage.Settled({ result })),
            ),
          ),
    RequestedCloseDialog: ($) =>
      $.model.pending ? $.model : $.emit(ThreadWorkspaceDialogEvents.RequestedClose()),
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
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, {
        onClose: () => ThreadWorkspaceDialogMessage.RequestedCloseDialog(),
      }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          resolve: m,
          showClose: !model.pending,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Continue without project"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg("This thread will continue in an empty folder. Its conversation stays here."),
                ),
              ),
            ),
            model.error !== null &&
              Dialog.Panel(h).children(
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
                disabled: model.pending,
                onPress: ThreadWorkspaceDialogMessage.PressedSubmit(),
              }).children(model.pending ? m(msg("Saving…")) : m(msg("Continue"))),
            ),
          ],
        }),
    });
  },
});

export const ThreadWorkspaceDialog = ThreadWorkspaceDialogNoDeps.pipe(
  Component.provide(MoveThreadWorkspace.layer),
);
