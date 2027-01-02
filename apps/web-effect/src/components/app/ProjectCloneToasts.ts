import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import { projectCloneDisplayName } from "@t3tools/contracts/projectClone";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { DraftId } from "../../routes.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import { clearEmptyProjectDraftSessions } from "../sidebar/draftSessions.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  EnvironmentClone,
  ProjectCloneChoice,
  ProjectCloneToasts as ClonesService,
} from "../../services/ProjectCloneToasts.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's ProjectCloneToastCoordinator: a background clone's progress, finish or failure
// shows as a toast, unless its project is on screen, whose composer shows the same progress.
// App draws each toast's buttons from its id and type, and relays them back through the service.

const TOAST_PREFIX = "project-clone:";

const toastIdOf = (key: string) => `${TOAST_PREFIX}${key}`;

/** The project a clone toast is for, or null for another toast. */
export const parseProjectCloneToastId = (id: string): ScopedProjectRef | null =>
  id.startsWith(TOAST_PREFIX) ? parseScopedProjectKey(id.slice(TOAST_PREFIX.length)) : null;

/** The toast's buttons for App, by its type: Cancel, Open project, or Remove project and Retry. */
export const projectCloneToastActions = <Msg>(
  m: M,
  type: string | undefined,
  choose: (choice: ProjectCloneChoice) => Msg,
): ReadonlyArray<Toast.ToastAction<Msg>> =>
  type === "loading"
    ? [{ label: m(msg("Cancel")), onPress: choose("cancel") }]
    : type === "success"
      ? [{ label: m(msg("Open project")), onPress: choose("open") }]
      : [
          { label: m(msg("Remove project")), onPress: choose("remove") },
          { label: m(msg("Retry")), onPress: choose("retry") },
        ];

const Tracked = Schema.Struct({
  renderedKey: Schema.String,
  phase: Schema.String,
  startedAt: Schema.String,
  /** The user closed it; updates to the same attempt stay closed, as apps/web's `closed`. */
  closed: Schema.Boolean,
});
type Tracked = typeof Tracked.Type;

const renderKey = ({ clone }: EnvironmentClone) =>
  `${clone.phase}:${clone.stage}:${clone.percent ?? ""}:${clone.detail ?? ""}:${clone.stalled === true}:${clone.error ?? ""}`;

export const ProjectCloneToastsMessage = UiSchema.TaggedEnum({
  ReceivedClones: { clones: Schema.Array(EnvironmentClone) },
  ChoseAction: { project: ScopedProjectRef, choice: ProjectCloneChoice },
  FailedAction: { title: Schema.String, message: Schema.String },
  RemovedProject: { draftIds: Schema.Array(DraftId) },
});
const Msg = ProjectCloneToastsMessage;

export const ProjectCloneToastsEvents = UiSchema.TaggedEnum({
  RequestedOpenProject: { project: ScopedProjectRef },
  /** The removed project's drafts that held nothing are gone; one on screen leaves for home. */
  ClearedDrafts: { draftIds: Schema.Array(DraftId) },
});

/** App's toast buttons post here; the coordinator hears them through the service. */
export class ChooseProjectCloneAction extends Command.Service<ChooseProjectCloneAction>()(
  "t3/ProjectCloneToasts/Choose",
  { args: { project: ScopedProjectRef, choice: ProjectCloneChoice }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(ClonesService),
      (service) =>
        ({ project, choice }) =>
          Effect.as(service.choose(project, choice), Component.noop),
    ),
  );
}

export class SetCloneToastsSilenced extends Command.Service<SetCloneToastsSilenced>()(
  "t3/ProjectCloneToasts/SetSilenced",
  { args: { project: ScopedProjectRef, silenced: Schema.Boolean }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(ClonesService),
      (service) =>
        ({ project, silenced }) =>
          Effect.as(
            silenced ? service.silence(project) : service.unsilence(project),
            Component.noop,
          ),
    ),
  );
}

class RunCloneAction extends Command.Service<RunCloneAction>()("t3/ProjectCloneToasts/Run", {
  args: {
    project: ScopedProjectRef,
    action: Schema.Literals(["cancel", "retry", "remove"]),
    failureTitle: Schema.String,
    fallbackMessage: Schema.String,
  },
  success: Schema.Union([Component.Noop, ProjectCloneToastsMessage]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.context<ClonesService | ComposerApi.ComposerApi>(),
      (context) =>
        ({ project, action, failureTitle, fallbackMessage }) =>
          Effect.gen(function* () {
            const service = yield* ClonesService;
            if (action !== "remove") {
              yield* service.act(project, action);
              return Component.noop;
            }
            yield* service.remove(project);
            return Msg.RemovedProject({
              draftIds: yield* clearEmptyProjectDraftSessions(project),
            });
          }).pipe(
            Effect.provideContext(context),
            Effect.catch((error) =>
              Effect.succeed(
                Msg.FailedAction({
                  title: failureTitle,
                  message:
                    error.cause instanceof Error && error.cause.message.length > 0
                      ? error.cause.message
                      : fallbackMessage,
                }),
              ),
            ),
          ),
    ),
  );
}

export const ProjectCloneToasts = Html.component({
  name: "ProjectCloneToasts",
  props: Schema.Struct({
    /** The project whose new-thread draft is on screen. */
    viewingProject: Schema.NullOr(ScopedProjectRef),
  }),
  model: Schema.Struct({
    tracked: Schema.Record(Schema.String, Tracked),
    /** The clones the latest list held; a closed toast of one that left it is forgotten. */
    live: Schema.Array(Schema.String),
  }),
  message: ProjectCloneToastsMessage,
  events: ProjectCloneToastsEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ tracked: {}, live: [] }),
    update: {
      ReceivedClones: ($, { clones }) => {
        const m = messagesFor($.reads.i18n.locale);
        const viewing = $.props.viewingProject;
        const tracked: Record<string, Tracked> = { ...$.model.tracked };
        const requests: Array<
          | ReturnType<typeof Toast.add>
          | ReturnType<typeof Toast.update>
          | ReturnType<typeof Toast.close>
        > = [];
        const silence: Array<ScopedProjectRef> = [];
        const seen = new Set<string>();
        const drop = (key: string) => {
          if (tracked[key] !== undefined) requests.push(Toast.close(toastIdOf(key)));
          delete tracked[key];
        };
        for (const entry of clones) {
          const { clone } = entry;
          const project = { environmentId: entry.environmentId, projectId: clone.projectId };
          const key = scopedProjectKey(project);
          seen.add(key);
          if (
            viewing !== null &&
            viewing.environmentId === project.environmentId &&
            viewing.projectId === project.projectId
          ) {
            if (!entry.silenced) silence.push(project);
            drop(key);
            continue;
          }
          if (entry.silenced && (clone.phase === "running" || clone.phase === "done")) {
            drop(key);
            continue;
          }
          const before = tracked[key];
          const rendered = renderKey(entry);
          const sameAttempt = before?.startedAt === clone.startedAt;
          if (sameAttempt && before.renderedKey === rendered) continue;
          if (
            sameAttempt &&
            before.closed &&
            (before.phase !== "running" || clone.phase !== "failed")
          ) {
            continue;
          }
          const name = projectCloneDisplayName(clone);
          const cancelled = clone.phase === "cancelled";
          const toast =
            clone.phase === "running"
              ? {
                  title: m(msg`Cloning ${{ name }}`),
                  description: projectCloneProgressSummary(clone, m),
                  variant: "loading" as const,
                  timeout: 0,
                }
              : clone.phase === "done"
                ? {
                    title: m(msg`Cloned ${{ name }}`),
                    description: clone.destinationPath,
                    variant: "success" as const,
                    timeout: 8_000,
                  }
                : {
                    title: cancelled
                      ? m(msg`Cancelled cloning ${{ name }}`)
                      : m(msg`Failed to clone ${{ name }}`),
                    description: cancelled
                      ? clone.destinationPath
                      : (clone.error ?? m(msg("The clone failed."))),
                    variant: cancelled ? ("info" as const) : ("error" as const),
                    timeout: 0,
                  };
          requests.push(
            before !== undefined && !before.closed
              ? Toast.update(toastIdOf(key), toast)
              : Toast.add({ id: toastIdOf(key), ...toast }),
          );
          tracked[key] = {
            renderedKey: rendered,
            phase: clone.phase,
            startedAt: clone.startedAt,
            closed: false,
          };
        }
        for (const [key, entry] of Object.entries(tracked)) {
          if (seen.has(key)) continue;
          // A finished clone's toast can outlive its snapshot; Open project and its close still
          // need its entry.
          if (entry.phase === "done" && !entry.closed) continue;
          if (entry.phase !== "done") requests.push(Toast.close(toastIdOf(key)));
          delete tracked[key];
        }
        const evolved = $.evolve({ tracked, live: [...seen] }).run(
          ...silence.map((project) => SetCloneToastsSilenced.make({ project, silenced: true })),
        );
        const [head, ...rest] = requests;
        if (head === undefined) return evolved;
        let step = evolved.send(Toast.Owner, head);
        for (const request of rest) step = step.send(Toast.Owner, request);
        return step;
      },
      ChoseAction: ($, { project, choice }) => {
        const m = messagesFor($.reads.i18n.locale);
        const key = scopedProjectKey(project);
        const entry = $.model.tracked[key];
        const run = (action: "cancel" | "retry" | "remove", failureTitle: string) =>
          RunCloneAction.make({
            project,
            action,
            failureTitle,
            fallbackMessage: m(msg("An error occurred.")),
          });
        switch (choice) {
          case "cancel":
            return $.run(run("cancel", m(msg("Failed to cancel clone"))));
          case "retry":
            return $.run(
              SetCloneToastsSilenced.make({ project, silenced: false }),
              run("retry", m(msg("Failed to retry clone"))),
            );
          case "remove":
            return $.run(run("remove", m(msg("Failed to remove project"))));
          case "open": {
            const { [key]: _closed, ...tracked } = $.model.tracked;
            return $.evolve({ tracked })
              .send(Toast.Owner, Toast.close(toastIdOf(key)))
              .run(SetCloneToastsSilenced.make({ project, silenced: true }))
              .emit(ProjectCloneToastsEvents.RequestedOpenProject({ project }));
          }
          case "closed": {
            if (entry === undefined) return $;
            if ($.model.live.includes(key)) {
              return $.evolve({
                tracked: { ...$.model.tracked, [key]: { ...entry, closed: true } },
              });
            }
            const { [key]: _gone, ...tracked } = $.model.tracked;
            return $.evolve({ tracked });
          }
        }
      },
      RemovedProject: ($, { draftIds }) =>
        draftIds.length === 0 ? $ : $.emit(ProjectCloneToastsEvents.ClearedDrafts({ draftIds })),
      FailedAction: ($, { title, message }) =>
        $.send(
          Toast.Owner,
          Toast.add({ id: "project-clone-action", variant: "error", title, description: message }),
        ),
    },
    subscriptions: () => [
      Subscription.make(
        "project-clone:clones",
        Stream.unwrap(
          Effect.map(Effect.service(ClonesService), (service) =>
            service.clones.pipe(Stream.map((clones) => Msg.ReceivedClones({ clones }))),
          ),
        ),
      ),
      Subscription.make(
        "project-clone:choices",
        Stream.unwrap(
          Effect.map(Effect.service(ClonesService), (service) =>
            service.choices.pipe(
              Stream.map(({ project, choice }) => Msg.ChoseAction({ project, choice })),
            ),
          ),
        ),
      ),
    ],
    view: (h) => h.span.class("hidden"),
  })
  .pipe(Component.provide([SetCloneToastsSilenced.layer, RunCloneAction.layer]));
