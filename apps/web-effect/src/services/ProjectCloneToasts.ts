import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as T3Rpc from "./T3Rpc.ts";

/** A clone in one environment, and whether its progress stays out of toasts. */
export const EnvironmentClone = Schema.Struct({
  environmentId: EnvironmentId,
  clone: ProjectCloneSnapshot,
  silenced: Schema.Boolean,
});
export type EnvironmentClone = typeof EnvironmentClone.Type;

/** What a clone toast's buttons ask for, plus the user closing it. */
export const ProjectCloneChoice = Schema.Literals(["cancel", "retry", "open", "remove", "closed"]);
export type ProjectCloneChoice = typeof ProjectCloneChoice.Type;

export class ProjectCloneActionError extends Schema.TaggedError<ProjectCloneActionError>()(
  "ProjectCloneActionError",
  { cause: Schema.Defect() },
) {}

/**
 * apps/web's projectClones state for its ProjectCloneToastCoordinator: every connected
 * environment's clones, the projects whose progress stays out of toasts (one on screen, or one
 * the add-to-machine dialog is starting), the clone actions, and App's toast buttons relayed to
 * the coordinator.
 */
export class ProjectCloneToasts extends Context.Service<
  ProjectCloneToasts,
  {
    readonly clones: Stream.Stream<ReadonlyArray<EnvironmentClone>>;
    readonly silence: (ref: ScopedProjectRef) => Effect.Effect<void>;
    readonly unsilence: (ref: ScopedProjectRef) => Effect.Effect<void>;
    readonly act: (
      ref: ScopedProjectRef,
      action: "cancel" | "retry",
    ) => Effect.Effect<void, ProjectCloneActionError>;
    /** Removes the project unforced, so a thread made since the failed clone is never deleted. */
    readonly remove: (ref: ScopedProjectRef) => Effect.Effect<void, ProjectCloneActionError>;
    readonly choose: (ref: ScopedProjectRef, choice: ProjectCloneChoice) => Effect.Effect<void>;
    readonly choices: Stream.Stream<{
      readonly project: ScopedProjectRef;
      readonly choice: ProjectCloneChoice;
    }>;
  }
>()("@t3tools/web-effect/services/ProjectCloneToasts") {}

const sameIds = (a: ReadonlyArray<EnvironmentId>, b: ReadonlyArray<EnvironmentId>) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

const environmentClones = Stream.unwrap(
  Effect.map(T3Rpc.T3Rpc, (rpc) =>
    rpc.follow((client) => client[WS_METHODS.subscribeProjectClones]({})),
  ),
);

export const layer = Layer.effect(
  ProjectCloneToasts,
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const context = yield* Effect.context<EnvironmentServices.EnvironmentServices | T3Rpc.T3Rpc>();
    const silenced = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
    const choices = yield* PubSub.unbounded<{
      readonly project: ScopedProjectRef;
      readonly choice: ProjectCloneChoice;
    }>();
    const inEnvironment = <A, E>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, T3Rpc.T3Rpc>,
    ) =>
      EnvironmentServices.inEnvironment(environmentId)(effect).pipe(
        Effect.provideContext(context),
        Effect.mapError((cause) => new ProjectCloneActionError({ cause })),
      );

    // A disconnected environment's clones drop out, as apps/web's list follows its server config.
    const listed = environments.entries.pipe(
      Stream.map((entries) =>
        entries
          .filter((entry) => entry.enabled !== false && entry.phase === "connected")
          .map((entry) => entry.environmentId),
      ),
      Stream.changesWith(sameIds),
      Stream.switchMap((ids) =>
        ids.length === 0
          ? Stream.succeed<ReadonlyArray<ReadonlyArray<EnvironmentClone>>>([])
          : Stream.zipLatestAll(
              ...ids.map((environmentId) =>
                EnvironmentServices.streamInEnvironment(environmentId)(environmentClones).pipe(
                  Stream.map((clones) =>
                    clones.map((clone): EnvironmentClone => ({
                      environmentId,
                      clone,
                      silenced: false,
                    })),
                  ),
                  Stream.catchCause(() => Stream.succeed([])),
                  Stream.provideContext(context),
                ),
              ),
            ),
      ),
    );

    return ProjectCloneToasts.of({
      clones: Stream.zipLatest(listed, SubscriptionRef.changes(silenced)).pipe(
        Stream.map(([lists, quiet]) =>
          lists.flat().map((entry) => ({
            ...entry,
            silenced: quiet.has(
              scopedProjectKey({
                environmentId: entry.environmentId,
                projectId: entry.clone.projectId,
              }),
            ),
          })),
        ),
      ),
      silence: Effect.fn("ProjectCloneToasts.silence")(function* (ref) {
        yield* SubscriptionRef.update(silenced, (keys) => new Set(keys).add(scopedProjectKey(ref)));
      }),
      unsilence: Effect.fn("ProjectCloneToasts.unsilence")(function* (ref) {
        yield* SubscriptionRef.update(silenced, (keys) => {
          const next = new Set(keys);
          next.delete(scopedProjectKey(ref));
          return next;
        });
      }),
      act: Effect.fn("ProjectCloneToasts.act")(function* (ref, action) {
        yield* inEnvironment(
          ref.environmentId,
          Effect.gen(function* () {
            const client = yield* (yield* T3Rpc.T3Rpc).client;
            const payload = { projectId: ref.projectId };
            yield* action === "cancel"
              ? client[WS_METHODS.projectCloneCancel](payload)
              : client[WS_METHODS.projectCloneRetry](payload);
          }),
        );
      }),
      remove: Effect.fn("ProjectCloneToasts.remove")(function* (ref) {
        yield* inEnvironment(
          ref.environmentId,
          Effect.gen(function* () {
            const client = yield* (yield* T3Rpc.T3Rpc).client;
            const commandId = CommandId.make(SecureRandom.uuidV4Unsafe());
            yield* client[WS_METHODS.projectsMutate]({
              type: "project.delete",
              commandId,
              projectId: ref.projectId,
            });
          }),
        );
      }),
      choose: Effect.fn("ProjectCloneToasts.choose")(function* (project, choice) {
        yield* PubSub.publish(choices, { project, choice });
      }),
      choices: Stream.fromPubSub(choices),
    });
  }),
);
