import { CommandId, SourceControlProviderKind } from "@t3tools/contracts";
import type {
  Project,
  ProjectCloneSnapshot,
  ProjectCloneStage,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectId,
  SourceControlCloneProtocol,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import {
  OrchestrationDispatchCommandError,
  PROJECT_CLONE_DETAIL_MAX_LENGTH,
  PROJECT_CLONE_ERROR_MAX_LENGTH,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import type { ProjectConflictError, ProjectService } from "./ProjectService.ts";
import { cutGraphemes } from "./WorktreeSetupTracker.ts";

export class ProjectCloneTracker extends Context.Service<
  ProjectCloneTracker,
  {
    readonly start: (
      input: ProjectCloneStartInput,
      hooks: ProjectCloneHooks,
      options?: ProjectCloneStartOptions,
    ) => Effect.Effect<
      ProjectCloneStartResult,
      SourceControlRepositoryError | OrchestrationDispatchCommandError
    >;
    /** Interrupts a running clone; git's staging folder goes with it, never a landed checkout. */
    readonly cancel: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly retry: (projectId: ProjectId) => Effect.Effect<boolean, SourceControlRepositoryError>;
    /**
     * Stops tracking and interrupts any running clone. A checkout that landed stays; before
     * that, only git's own staging folder goes.
     */
    readonly discard: (projectId: ProjectId) => Effect.Effect<void>;
    readonly get: (projectId: ProjectId) => Effect.Effect<ProjectCloneSnapshot | null>;
    /**
     * The clone into `destinationPath`. A running or finished one started the same way
     * (URL, subdirectory, and at least the protocol restriction asked for) takes `claimant`
     * as one more caller relying on it, before the caller looks at the folder itself. One
     * `accepts` refuses, checked under the tracker's lock, is never claimed.
     */
    readonly join: (input: {
      readonly destinationPath: string;
      readonly cloneUrl: string;
      readonly subdirectory: string | null;
      readonly restrictProtocols: boolean;
      readonly claimant: string;
      readonly accepts?: (clone: ProjectCloneSnapshot) => boolean;
    }) => Effect.Effect<{
      readonly snapshot: ProjectCloneSnapshot;
      readonly compatible: boolean;
      readonly accepted: boolean;
      readonly claimed: boolean;
    } | null>;
    /**
     * Drops `claimant` from the clone it claimed, wherever that clone goes. The last one out
     * stops a running clone and removes what it created. Returns the clone let go of, if any,
     * and whether it stopped.
     */
    readonly release: (claimant: string) => Effect.Effect<{
      readonly snapshot: ProjectCloneSnapshot;
      readonly stopped: boolean;
    } | null>;
    /**
     * Ends a failed or cancelled clone started for claimants: removes the folders it created
     * while still empty, and its project while still at its folder without threads. A checkout
     * that landed, and anything that was there before, stays. Returns the claimants it still
     * had, none when nothing was abandoned.
     */
    readonly abandon: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
    readonly stream: Stream.Stream<ReadonlyArray<ProjectCloneSnapshot>>;
  }
>()("t3/project/ProjectCloneTracker") {}

export interface ProjectCloneStartOptions {
  /** Passed to git for every attempt and retry; see `SourceControlCloneOptions`. */
  readonly restrictProtocols?: boolean;
  /**
   * The first caller relying on the clone, which marks it as started for callers rather
   * than by a person: the last claimant's release cleans up after it.
   */
  readonly claimant?: string;
}

/** Settling a cloned project failed, so the clone is not done. */
export class ProjectCloneFinishError extends Schema.TaggedError<ProjectCloneFinishError>()(
  "ProjectCloneFinishError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface ProjectCloneHooks {
  /** Fails with `ProjectConflictError` when another project already owns the destination. */
  readonly createProject: (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly createdAt: string;
  }) => Effect.Effect<void, OrchestrationDispatchCommandError | ProjectConflictError>;
  /** Settles the project on its checkout; a failure fails the clone. */
  readonly onCloned: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly subdirectory: string | null;
  }) => Effect.Effect<void, ProjectCloneFinishError>;
  /**
   * Whether the project already registered at the destination may take the clone. Without
   * this hook, another project there refuses the clone.
   */
  readonly reuseProject?: (projectId: ProjectId) => Effect.Effect<boolean>;
  /**
   * Deletes a project this clone created, when the clone is abandoned: only while it is still
   * at the clone's folder and has no threads.
   */
  readonly deleteProject?: (input: {
    readonly projectId: ProjectId;
    readonly repositoryRoot: string;
    readonly subdirectory: string | null;
  }) => Effect.Effect<void>;
  /** See `SourceControlCloneOptions.onStagingCreated`. */
  readonly onStagingCreated?: (
    stagingPath: string,
  ) => Effect.Effect<void, SourceControlRepositoryError>;
  /** See `SourceControlCloneOptions.beforeLand`. */
  readonly beforeLand?: (checkoutPath: string) => Effect.Effect<void, SourceControlRepositoryError>;
}

/**
 * The project lifecycle every tracked clone shares: register the project on the empty
 * destination, settle it on its checkout once cloned, and delete it if abandoned. With
 * `strictSubdirectory`, a missing subdirectory fails the clone instead of opening the root.
 */
export const projectCloneHooks = (
  projects: ProjectService["Service"],
  options?: {
    readonly strictSubdirectory?: boolean;
    /** Whether a project already owning the folder may take the clone; see the hook. */
    readonly reuseProject?: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly afterFinish?: (project: Project) => Effect.Effect<void>;
  },
): ProjectCloneHooks => ({
  createProject: (project) =>
    projects
      .create({
        commandId: CommandId.make(`project-clone-create:${project.projectId}`),
        projectId: project.projectId,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        createWorkspaceRootIfMissing: true,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError((cause) =>
          cause._tag === "ProjectConflictError"
            ? cause
            : new OrchestrationDispatchCommandError({
                message: "Failed to create clone project.",
                cause,
              }),
        ),
      ),
  onCloned: (clone) =>
    projects.finishClone({ ...clone, strict: options?.strictSubdirectory === true }).pipe(
      Effect.tap((project) => options?.afterFinish?.(project) ?? Effect.void),
      Effect.asVoid,
      Effect.mapError((cause) => new ProjectCloneFinishError({ detail: cause.message, cause })),
    ),
  ...(options?.reuseProject === undefined ? {} : { reuseProject: options.reuseProject }),
  deleteProject: ({ projectId, repositoryRoot, subdirectory }) =>
    projects
      .delete({
        commandId: CommandId.make(`project-clone-abandon:${projectId}`),
        projectId,
        onlyAtClone: { repositoryRoot, subdirectory },
      })
      .pipe(Effect.asVoid, Effect.ignoreCause({ log: true })),
});

const DONE_RETENTION = "30 seconds";
// Git prints nothing while a transfer waits on the network, and the kernel can
// take 15+ minutes to give up on a dead connection. Without this the banner
// keeps showing the last transfer speed as if data were still arriving.
const STALL_AFTER = "20 seconds";

function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${cutGraphemes(text, maxLength - 1)}…`;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface TrackedClone {
  readonly snapshot: ProjectCloneSnapshot;
  readonly fiber: Fiber.Fiber<unknown, unknown> | null;
  readonly hooks: ProjectCloneHooks;
  readonly input: {
    /** What git is given; may carry credentials and never leaves the server. */
    readonly cloneUrl: string;
    readonly destinationPath: string;
    readonly repository: SourceControlRepositoryInfo | null;
    readonly protocol: SourceControlCloneProtocol;
    readonly subdirectory: string | null;
    readonly restrictProtocols: boolean;
  };
  /** Callers relying on a clone started for them; null for one a person started. */
  readonly claimants: ReadonlySet<string> | null;
  /**
   * Whether the checkout reached the destination; before that it holds none of this clone's.
   * After, the checkout is the destination's: no cleanup removes it, and a retry only settles.
   */
  readonly landed: boolean;
  /** What this clone made, which is all its cleanup may remove. */
  readonly created: {
    readonly project: boolean;
    readonly destination: boolean;
    readonly directories: ReadonlyArray<string>;
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  const clones = yield* Ref.make(new Map<ProjectId, TrackedClone>());
  const changes = yield* PubSub.unbounded<ReadonlyArray<ProjectCloneSnapshot>>();
  const retentionFibers = new Map<ProjectId, Fiber.Fiber<unknown, never>>();
  let sequence = 0;
  const cloneScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(cloneScope, Exit.void));
  // Serialize actions on the shared entry and directory so retries cannot race clones.
  const actionLock = yield* Semaphore.make(1);
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => actionLock.withPermits(1)(effect);

  const list = Ref.get(clones).pipe(
    Effect.map((current) => Array.from(current.values(), (tracked) => tracked.snapshot)),
  );
  const publish = list.pipe(Effect.flatMap((snapshots) => PubSub.publish(changes, snapshots)));

  const modify = (
    projectId: ProjectId,
    mutate: (tracked: TrackedClone) => TrackedClone,
  ): Effect.Effect<ProjectCloneSnapshot | null> =>
    Ref.modify(clones, (current) => {
      const existing = current.get(projectId);
      if (!existing) return [null, current] as const;
      const nextTracked = mutate(existing);
      const nextSnapshot = { ...nextTracked.snapshot, sequence: ++sequence };
      const next = new Map(current);
      next.set(projectId, { ...nextTracked, snapshot: nextSnapshot });
      return [nextSnapshot, next] as const;
    }).pipe(Effect.tap((snapshot) => (snapshot ? publish : Effect.void)));

  const clearRetention = (projectId: ProjectId) => {
    const fiber = retentionFibers.get(projectId);
    retentionFibers.delete(projectId);
    return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
  };

  const remove = (projectId: ProjectId) =>
    Ref.update(clones, (current) => {
      if (!current.has(projectId)) return current;
      const next = new Map(current);
      next.delete(projectId);
      return next;
    }).pipe(Effect.andThen(publish));

  const scheduleRemoval = Effect.fn("ProjectCloneTracker.scheduleRemoval")(function* (
    projectId: ProjectId,
  ) {
    yield* clearRetention(projectId);
    const fiber = yield* remove(projectId).pipe(
      Effect.delay(DONE_RETENTION),
      Effect.ensuring(
        Effect.sync(() => {
          if (retentionFibers.get(projectId) === fiber) retentionFibers.delete(projectId);
        }),
      ),
      Effect.forkDetach,
    );
    retentionFibers.set(projectId, fiber);
  });

  const progress = (
    projectId: ProjectId,
    update: {
      readonly stage: ProjectCloneStage;
      readonly percent: number | null;
      readonly detail: string | null;
    },
  ) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: {
        ...tracked.snapshot,
        stage: update.stage,
        percent: update.percent,
        detail:
          update.detail === null ? null : clampText(update.detail, PROJECT_CLONE_DETAIL_MAX_LENGTH),
        stalled: false,
      },
    })).pipe(Effect.asVoid);

  const markStalled = (projectId: ProjectId) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: { ...tracked.snapshot, stalled: true },
    })).pipe(Effect.asVoid);

  /** Marks the clone stalled once, then waits for git to speak again. */
  const watchForStall = (projectId: ProjectId, pulses: Queue.Dequeue<void>) =>
    Queue.take(pulses).pipe(
      Effect.timeoutOption(STALL_AFTER),
      Effect.flatMap((pulse) =>
        Option.isSome(pulse)
          ? Effect.void
          : markStalled(projectId).pipe(Effect.andThen(Queue.take(pulses))),
      ),
      Effect.forever,
    );

  const finish = Effect.fn("ProjectCloneTracker.finish")(function* (
    projectId: ProjectId,
    phase: "done" | "failed" | "cancelled",
    error: string | null,
  ) {
    const endedAt = yield* nowIso;
    yield* modify(projectId, (tracked) => ({
      ...tracked,
      fiber: null,
      snapshot: {
        ...tracked.snapshot,
        phase,
        endedAt,
        percent: phase === "done" ? 100 : tracked.snapshot.percent,
        stalled: false,
        error: error === null ? null : clampText(error, PROJECT_CLONE_ERROR_MAX_LENGTH),
      },
    }));
    if (phase === "done") yield* scheduleRemoval(projectId);
  });

  const markLanded = (projectId: ProjectId) =>
    Ref.update(clones, (current) => {
      const existing = current.get(projectId);
      if (!existing) return current;
      const next = new Map(current);
      next.set(projectId, { ...existing, landed: true });
      return next;
    });

  /**
   * Removes the folders the clone made, while still empty. Git never writes into the
   * destination, and its staging folder goes with the clone, so until the checkout landed the
   * folder holds only what preparing made or what arrived since. Once it landed, anyone may
   * have added to it, so nothing is removed.
   */
  const clearCheckout = Effect.fn("ProjectCloneTracker.clearCheckout")(function* (
    projectId: ProjectId,
    options?: { readonly abandoning: boolean },
  ) {
    const tracked = (yield* Ref.get(clones)).get(projectId);
    if (tracked === undefined || tracked.landed) return;
    const created = options?.abandoning === true ? tracked.created : undefined;
    yield* repositories.unprepareClone({
      destinationPath: tracked.input.destinationPath,
      destinationExisted: created?.destination !== true,
      createdDirectories: created?.directories ?? [],
    });
  });

  const cloneWatchingForStall = Effect.fn("ProjectCloneTracker.cloneWatchingForStall")(function* (
    projectId: ProjectId,
    tracked: TrackedClone,
  ) {
    const pulses = yield* Queue.sliding<void>(1);
    yield* watchForStall(projectId, pulses).pipe(Effect.forkScoped);
    return yield* repositories.cloneRepository(
      {
        remoteUrl: tracked.input.cloneUrl,
        destinationPath: tracked.input.destinationPath,
        protocol: tracked.input.protocol,
      },
      {
        onProgress: (update) =>
          Queue.offer(pulses, undefined).pipe(Effect.andThen(progress(projectId, update))),
        timeoutMs: null,
        restrictProtocols: tracked.input.restrictProtocols,
        onLanded: markLanded(projectId),
        ...(tracked.hooks.onStagingCreated === undefined
          ? {}
          : { onStagingCreated: tracked.hooks.onStagingCreated }),
        ...(tracked.hooks.beforeLand === undefined ? {} : { beforeLand: tracked.hooks.beforeLand }),
      },
    );
  }, Effect.scoped);

  /**
   * `onExit` records outcomes even on interruption; `matchCause` would be skipped. After git
   * the rest is uninterruptible: the hook settles the project before "done" is published, so a
   * late Cancel sees "done". A failed hook leaves the clone failed; a retry only settles again.
   */
  const runClone = (projectId: ProjectId, tracked: TrackedClone) =>
    Effect.uninterruptibleMask((restore) =>
      (tracked.landed ? Effect.void : restore(cloneWatchingForStall(projectId, tracked))).pipe(
        Effect.andThen(
          tracked.hooks.onCloned({
            projectId,
            workspaceRoot: tracked.input.destinationPath,
            subdirectory: tracked.input.subdirectory,
          }),
        ),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? finish(projectId, "done", null)
            : Cause.hasInterruptsOnly(exit.cause)
              ? finish(projectId, "cancelled", null)
              : finish(projectId, "failed", describeCloneFailure(exit.cause)),
        ),
      ),
    ).pipe(Effect.ignoreCause());

  const launch = Effect.fn("ProjectCloneTracker.launch")(function* (projectId: ProjectId) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    const fiber = yield* runClone(projectId, tracked).pipe(Effect.forkIn(cloneScope));
    yield* Ref.update(clones, (map) => {
      const existing = map.get(projectId);
      if (!existing) return map;
      const next = new Map(map);
      next.set(projectId, { ...existing, fiber });
      return next;
    });
  });

  const moveClaim = (from: ProjectId, to: ProjectId) =>
    Ref.modify(clones, (current) => {
      const claim = current.get(from);
      if (!claim || current.has(to)) return [false, current] as const;
      const next = new Map(current);
      next.delete(from);
      next.set(to, {
        ...claim,
        snapshot: { ...claim.snapshot, projectId: to },
        // The project and its folder were there before this clone.
        created: { project: false, destination: false, directories: [] },
      });
      return [true, next] as const;
    });

  const start: ProjectCloneTracker["Service"]["start"] = Effect.fn("ProjectCloneTracker.start")(
    function* (input, hooks, options) {
      const restrictProtocols = options?.restrictProtocols === true;
      const prepared = yield* repositories.prepareClone(input);
      // Git never ran for this clone, so only folders still empty are its to remove.
      const unprepare = repositories.unprepareClone(prepared);
      const startedAt = yield* nowIso;
      const snapshot: ProjectCloneSnapshot = {
        projectId: input.projectId,
        remoteUrl: prepared.remoteUrl,
        destinationPath: prepared.destinationPath,
        repository: prepared.repository,
        phase: "running",
        stage: "connecting",
        percent: null,
        detail: null,
        stalled: false,
        error: null,
        startedAt,
        endedAt: null,
        sequence: ++sequence,
      };
      const claim = yield* Ref.modify(clones, (current) => {
        const overlapping = Array.from(current.values()).filter(
          (tracked) =>
            tracked.snapshot.projectId === input.projectId ||
            tracked.input.destinationPath === prepared.destinationPath,
        );
        // Only a running clone owns its destination; a failed or cancelled one
        // left nothing behind, so a fresh start supersedes it.
        if (overlapping.some((tracked) => tracked.snapshot.phase === "running")) {
          return [null, current] as const;
        }
        const next = new Map(current);
        for (const stale of overlapping) next.delete(stale.snapshot.projectId);
        next.set(input.projectId, {
          snapshot,
          fiber: null,
          hooks,
          input: {
            cloneUrl: prepared.cloneUrl,
            destinationPath: prepared.destinationPath,
            repository: prepared.repository,
            protocol: input.protocol ?? "auto",
            subdirectory: input.subdirectory ?? null,
            restrictProtocols,
          },
          claimants: options?.claimant === undefined ? null : new Set([options.claimant]),
          landed: false,
          created: {
            project: true,
            destination: !prepared.destinationExisted,
            directories: prepared.createdDirectories,
          },
        });
        return [overlapping.map((stale) => stale.snapshot.projectId), next] as const;
      });
      const alreadyInProgress = new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider: input.provider ?? SourceControlProviderKind.make("unknown"),
        detail: "A clone into this destination is already in progress.",
      });
      if (claim === null) return yield* unprepare.pipe(Effect.andThen(alreadyInProgress));
      // A superseded done entry's pending removal would otherwise delete the new claim.
      yield* Effect.forEach(claim, clearRetention, { discard: true });
      // Finish or release the claim despite disconnects; a claim without a fiber cannot be cancelled or retried.
      const projectId = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* clearRetention(input.projectId);
          // Register before creation so racing thread.create and project.delete see the clone.
          const projectId = yield* hooks
            .createProject({
              projectId: input.projectId,
              title: input.title,
              workspaceRoot: prepared.destinationPath,
              createdAt: input.createdAt,
            })
            .pipe(
              Effect.as(input.projectId),
              // A failed clone's project still owns its empty folder after a restart
              // forgets the clone; clone for that project instead, when the hooks allow it.
              Effect.catchTags({
                ProjectConflictError: Effect.fnUntraced(function* (conflict) {
                  const reusable = yield* (
                    hooks.reuseProject?.(conflict.conflictingProjectId) ?? Effect.succeed(false)
                  );
                  if (!reusable) {
                    return yield* new OrchestrationDispatchCommandError({
                      message: `${conflict.message} Remove that project or choose another folder.`,
                    });
                  }
                  if (!(yield* moveClaim(input.projectId, conflict.conflictingProjectId))) {
                    return yield* alreadyInProgress;
                  }
                  return conflict.conflictingProjectId;
                }),
              }),
            );
          yield* publish;
          yield* launch(projectId);
          return projectId;
        }).pipe(Effect.tapError(() => remove(input.projectId).pipe(Effect.andThen(unprepare)))),
      );
      return {
        projectId,
        cwd: prepared.destinationPath,
        remoteUrl: prepared.remoteUrl,
        repository: prepared.repository,
      };
    },
  );

  const get: ProjectCloneTracker["Service"]["get"] = (projectId) =>
    Ref.get(clones).pipe(Effect.map((current) => current.get(projectId)?.snapshot ?? null));

  const cancel: ProjectCloneTracker["Service"]["cancel"] = Effect.fn("ProjectCloneTracker.cancel")(
    function* (projectId) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (!tracked || tracked.snapshot.phase !== "running" || !tracked.fiber) return false;
      // Finish cancellation despite disconnects to avoid dead fibers behind running snapshots.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Fiber.interrupt(tracked.fiber!);
          const after = yield* get(projectId);
          if (after?.phase === "done") return;
          if (after?.phase === "running") yield* finish(projectId, "cancelled", null);
          yield* clearCheckout(projectId).pipe(Effect.ignore);
        }),
      );
      return true;
    },
  );

  const retry: ProjectCloneTracker["Service"]["retry"] = Effect.fn("ProjectCloneTracker.retry")(
    function* (projectId) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (
        !tracked ||
        (tracked.snapshot.phase !== "failed" && tracked.snapshot.phase !== "cancelled")
      ) {
        return false;
      }
      yield* clearCheckout(projectId);
      const startedAt = yield* nowIso;
      yield* modify(projectId, (entry) => ({
        ...entry,
        snapshot: {
          ...entry.snapshot,
          phase: "running",
          stage: "connecting",
          percent: null,
          detail: null,
          stalled: false,
          error: null,
          startedAt,
          endedAt: null,
        },
      }));
      yield* launch(projectId);
      return true;
    },
  );

  const discard: ProjectCloneTracker["Service"]["discard"] = Effect.fn(
    "ProjectCloneTracker.discard",
  )(function* (projectId) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    if (tracked.fiber) yield* Fiber.interrupt(tracked.fiber);
    yield* clearCheckout(projectId).pipe(Effect.ignore);
    yield* clearRetention(projectId);
    yield* remove(projectId);
  });

  const join: ProjectCloneTracker["Service"]["join"] = (input) =>
    Ref.modify(clones, (current) => {
      const tracked = Array.from(current.values()).find(
        (entry) => entry.input.destinationPath === input.destinationPath,
      );
      if (tracked === undefined) return [null, current] as const;
      const compatible =
        tracked.input.cloneUrl === input.cloneUrl &&
        tracked.input.subdirectory === input.subdirectory &&
        (tracked.input.restrictProtocols || !input.restrictProtocols);
      const accepted = input.accepts?.(tracked.snapshot) ?? true;
      const joinable =
        compatible &&
        accepted &&
        tracked.claimants !== null &&
        (tracked.snapshot.phase === "running" || tracked.snapshot.phase === "done");
      const own = tracked.claimants?.has(input.claimant) === true;
      const result = { snapshot: tracked.snapshot, compatible, accepted, claimed: joinable || own };
      if (!joinable || own) return [result, current] as const;
      const next = new Map(current);
      next.set(tracked.snapshot.projectId, {
        ...tracked,
        claimants: new Set([...(tracked.claimants ?? []), input.claimant]),
      });
      return [result, next] as const;
    });

  const abandon: ProjectCloneTracker["Service"]["abandon"] = Effect.fn(
    "ProjectCloneTracker.abandon",
  )(function* (projectId) {
    const tracked = (yield* Ref.get(clones)).get(projectId);
    if (
      tracked === undefined ||
      tracked.claimants === null ||
      (tracked.snapshot.phase !== "failed" && tracked.snapshot.phase !== "cancelled")
    ) {
      return [];
    }
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* clearCheckout(projectId, { abandoning: true }).pipe(
          Effect.ignoreCause({ log: true }),
        );
        if (tracked.created.project) {
          yield* (
            tracked.hooks.deleteProject?.({
              projectId,
              repositoryRoot: tracked.input.destinationPath,
              subdirectory: tracked.input.subdirectory,
            }) ?? Effect.void
          );
        }
        yield* clearRetention(projectId);
        yield* remove(projectId);
      }),
    );
    return [...tracked.claimants];
  });

  const release: ProjectCloneTracker["Service"]["release"] = Effect.fn(
    "ProjectCloneTracker.release",
  )(function* (claimant) {
    const released = yield* Ref.modify(clones, (current) => {
      const tracked = Array.from(current.values()).find(
        (entry) => entry.claimants?.has(claimant) === true,
      );
      if (tracked === undefined) return [null, current] as const;
      const claimants = new Set(tracked.claimants);
      claimants.delete(claimant);
      const next = new Map(current);
      next.set(tracked.snapshot.projectId, { ...tracked, claimants });
      return [{ snapshot: tracked.snapshot, remaining: claimants.size }, next] as const;
    });
    if (released === null) return null;
    const { snapshot } = released;
    if (released.remaining !== 0) return { snapshot, stopped: false };
    const stopped = yield* cancel(snapshot.projectId);
    yield* abandon(snapshot.projectId);
    return { snapshot, stopped };
  });

  const stream: ProjectCloneTracker["Service"]["stream"] = Stream.callback<
    ReadonlyArray<ProjectCloneSnapshot>
  >(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, yield* list);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((snapshots) =>
            Effect.sync(() => Queue.offerUnsafe(mailbox, snapshots)),
          ),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  // Forwarders retain the underlying operation spans.
  return ProjectCloneTracker.of({
    start: Effect.fnUntraced(function* (input, hooks, options) {
      return yield* locked(start(input, hooks, options));
    }),
    cancel: Effect.fnUntraced(function* (projectId) {
      return yield* locked(cancel(projectId));
    }),
    retry: Effect.fnUntraced(function* (projectId) {
      return yield* locked(retry(projectId));
    }),
    discard: Effect.fnUntraced(function* (projectId) {
      return yield* locked(discard(projectId));
    }),
    get,
    // Under the lock, so a join never claims a clone that a release is stopping.
    join: Effect.fnUntraced(function* (input) {
      return yield* locked(join(input));
    }),
    release: Effect.fnUntraced(function* (claimant) {
      return yield* locked(release(claimant));
    }),
    abandon: Effect.fnUntraced(function* (projectId) {
      return yield* locked(abandon(projectId));
    }),
    stream,
  });
});

const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

/**
 * Every dispatch transport (WebSocket, HTTP) runs this before normalizing so no
 * client can start a thread on an empty tree, and no attachment copies are made
 * for a command that is about to be refused.
 */
export const rejectCommandsDuringClone = Effect.fn("ProjectCloneTracker.rejectCommandsDuringClone")(
  function* (
    tracker: ProjectCloneTracker["Service"],
    command: {
      readonly type: string;
      readonly projectId?: ProjectId;
      readonly bootstrap?: unknown;
    },
  ): Effect.fn.Return<void, OrchestrationDispatchCommandError> {
    const projectId =
      command.type === "thread.create"
        ? (command.projectId ?? null)
        : command.type === "thread.turn.start"
          ? bootstrapProjectId(command.bootstrap)
          : null;
    if (projectId === null) return;
    const clone = yield* tracker.get(projectId);
    if (clone === null || clone.phase === "done") return;
    return yield* new OrchestrationDispatchCommandError({
      message:
        clone.phase === "running"
          ? "The repository is still being cloned."
          : "The repository was not cloned. Retry the clone first.",
    });
  },
);

function bootstrapProjectId(bootstrap: unknown): ProjectId | null {
  if (typeof bootstrap !== "object" || bootstrap === null) return null;
  const createThread = (bootstrap as { createThread?: { projectId?: ProjectId } }).createThread;
  return createThread?.projectId ?? null;
}

function describeCloneFailure(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (isSourceControlRepositoryError(error)) return error.detail;
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "The repository could not be cloned.";
}

export const layer = Layer.effect(ProjectCloneTracker, make);
