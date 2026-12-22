import {
  CheckpointScopeId,
  CommandId,
  OrchestrationV2RunFinalizationOperation,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalized from "./RunFinalized.ts";

const REPOSITORY_REFRESH_CONCURRENCY = 4;

export class RunFinalizationError extends Schema.TaggedError<RunFinalizationError>()(
  "RunFinalizationError",
  {
    threadId: ThreadId,
    runId: RunId,
    scopeId: CheckpointScopeId,
    operation: OrchestrationV2RunFinalizationOperation,
    cause: Schema.Defect(),
  },
) {}

export const isRunFinalizationError = Schema.is(RunFinalizationError);

export class RunFinalizationRefreshError extends Schema.TaggedError<RunFinalizationRefreshError>()(
  "RunFinalizationRefreshError",
  { cwd: Schema.String, cause: Schema.Defect() },
) {}

export class RunFinalizationObserver extends Context.Reference<{
  readonly refreshAfterTurn: (projectId: ProjectId) => Effect.Effect<void>;
  readonly refresh: (input: {
    readonly cwd: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, RunFinalizationRefreshError>;
  /** Local status of the tracked repositories a run checkpointed. Returns before it finishes. */
  readonly refreshRepositories: (input: {
    readonly threadId: ThreadId;
    readonly cwds: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
}>("t3/orchestration-v2/RunFinalizationObserver", {
  defaultValue: () => ({
    refresh: () => Effect.void,
    refreshAfterTurn: () => Effect.void,
    refreshRepositories: () => Effect.void,
  }),
}) {}

export class RunFinalizationService extends Context.Service<
  RunFinalizationService,
  {
    /**
     * Captures the run's checkpoint, refreshes its workspace, then records
     * `run.finalized`. At-least-once: every step is safe to repeat, and a run
     * that already recorded its finalization is left as recorded. Every
     * failure outside the best-effort display refresh names the step that failed.
     */
    readonly finalize: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
    }) => Effect.Effect<void, RunFinalizationError>;
    /**
     * Gives up on a run's finalization after the worker's last attempt failed
     * at `operation`: fails the claimed capture effect and records
     * `run.finalization-failed` in one transaction. Returns false, recording
     * nothing, when `workerId` no longer holds the effect's lease.
     */
    readonly abandon: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
      readonly operation: OrchestrationV2RunFinalizationOperation;
      readonly effectId: string;
      readonly workerId: string;
      readonly error: string;
    }) => Effect.Effect<boolean, RunFinalizationError>;
  }
>()("t3/orchestration-v2/RunFinalizationService") {}

const make = Effect.gen(function* () {
  const checkpointCapture = yield* CheckpointCapture.CheckpointCaptureServiceV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const observer = yield* RunFinalizationObserver;
  const refreshes = yield* FiberSet.make<void>();

  const finalize = Effect.fn("RunFinalizationService.finalize")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scopeId: CheckpointScopeId;
  }) {
    // Unexpected defects fail the step too; an interruption is replayed.
    const failStep =
      (operation: OrchestrationV2RunFinalizationOperation) => (cause: Cause.Cause<unknown>) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(
              new RunFinalizationError({ ...input, operation, cause: Cause.squash(cause) }),
            );

    // A replay after a crash honours the disposition already recorded.
    if (
      yield* eventSink
        .hasRunFinalization(input.runId)
        .pipe(Effect.catchCause(failStep("capture-checkpoint")))
    )
      return;
    yield* checkpointCapture.execute(input).pipe(Effect.catchCause(failStep("capture-checkpoint")));
    yield* Effect.gen(function* () {
      const projection = yield* projections.getCheckpointContext(input.threadId);
      const cwd = projection.checkpointScopes.find((scope) => scope.id === input.scopeId)?.cwd;
      if (cwd !== undefined) {
        // The refresh only updates the display, so the thread's next turn must not wait for it.
        // Never replaced by a newer one: back-to-back turns would interrupt each before it publishes.
        yield* observer.refresh({ cwd, threadId: input.threadId, runId: input.runId }).pipe(
          Effect.catchTags({
            RunFinalizationRefreshError: (cause) =>
              Effect.logWarning("Failed to refresh workspace after checkpoint capture", {
                ...input,
                cause,
              }),
          }),
          FiberSet.run(refreshes),
        );
      }
      const refresh = yield* projections.getCheckpointRefresh(input.threadId, input.runId);
      const cwds = refresh.scopes.flatMap((scope) =>
        scope.hasCheckpointForRun ? [scope.cwd] : [],
      );
      if (cwds.length > 0) yield* observer.refreshRepositories({ threadId: input.threadId, cwds });
    }).pipe(Effect.catchCause(failStep("refresh-workspace")));
    yield* Effect.gen(function* () {
      const { run } = yield* projections.getCheckpointCaptureContext(input.threadId, input);
      // A rolled-back run was discarded before its capture ran.
      const outcome = run === undefined ? null : RunFinalized.runFinalizedOutcome(run.status);
      if (run === undefined || outcome === null) return;
      // EventSink drops the event when this run already recorded its finalization.
      yield* eventSink.write({
        commandId: CommandId.make(`command:effect:run.finalized:${run.id}`),
        events: [
          RunFinalized.makeRunFinalizedEvent({ run, outcome, occurredAt: yield* DateTime.now }),
        ],
      });
    }).pipe(Effect.catchCause(failStep("record-finalized")));
  });

  const abandon: RunFinalizationService["Service"]["abandon"] = Effect.fn(
    "RunFinalizationService.abandon",
  )(
    function* (input) {
      const { run } = yield* projections.getCheckpointCaptureContext(input.threadId, input);
      const { committed } = yield* eventSink.failEffect({
        commandId: CommandId.make(`command:effect:run.finalization-failed:${input.runId}`),
        effectId: input.effectId,
        workerId: input.workerId,
        error: input.error,
        // A rolled-back run was discarded; there is nothing to report.
        events:
          run === undefined || run.status === "rolled_back"
            ? []
            : [
                RunFinalized.makeRunFinalizationFailedEvent({
                  run,
                  operation: input.operation,
                  occurredAt: yield* DateTime.now,
                }),
              ],
      });
      return committed;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new RunFinalizationError({
              threadId: input.threadId,
              runId: input.runId,
              scopeId: input.scopeId,
              operation: input.operation,
              cause,
            }),
        ),
      ),
  );

  return RunFinalizationService.of({ finalize, abandon });
});

export const layer = Layer.effect(RunFinalizationService, make);

export function shouldRefreshPullRequestStatus(input: {
  readonly refName: string | null;
  readonly isDefaultRef: boolean;
  readonly threadBranch: string | null;
  readonly activeRunId: RunId | null;
  readonly completedRunId: RunId;
}): boolean {
  if (input.refName === null || input.isDefaultRef) return false;
  if (input.threadBranch !== input.refName) return false;
  if (input.activeRunId !== null && input.activeRunId !== input.completedRunId) return false;
  return true;
}

export const layerObserver = Layer.effect(
  RunFinalizationObserver,
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const projects = yield* ProjectService.ProjectService;
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    const pullRequestLookups = yield* FiberMap.make<string>();
    const repositoryRefreshes = yield* FiberMap.make<ThreadId>();
    const repositoryBatches = new WeakMap<
      Fiber.Fiber<unknown, unknown>,
      { readonly cwds: ReadonlyArray<string>; readonly finished: Set<string> }
    >();
    const identityRefreshes = yield* FiberMap.make<ProjectId>();
    // A turn can add the first remote (`git remote add`, `gh repo create --push`), which the
    // enrichment and resolver caches would otherwise keep reporting as missing for a minute.
    const refreshMissingRepositoryIdentity = Effect.fn(
      "RunFinalizationService.refreshMissingRepositoryIdentity",
    )(
      function* (projectId: ProjectId) {
        const project = yield* projects.getById(projectId);
        if (Option.isNone(project)) return;
        const { workspaceRoot } = project.value;
        if ((yield* enrichment.readRepositoryIdentity(workspaceRoot)) !== null) return;
        yield* enrichment.refreshRepositoryIdentity(workspaceRoot);
      },
      (effect, projectId) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to refresh repository identity after run completion", {
              projectId,
              detail: error.message,
            }),
          ),
        ),
    );
    return {
      refreshAfterTurn: pullRequests.refreshAfterTurn,
      // A project can track dozens of repositories, so the next turn must not wait for them all.
      // A newer turn's refresh replaces a running one, so an older read cannot publish last, and
      // takes over the repositories it had not finished.
      refreshRepositories: Effect.fn("RunFinalizationService.refreshRepositories")(function* ({
        threadId,
        cwds,
      }) {
        const running = yield* FiberMap.get(repositoryRefreshes, threadId);
        const replaced = Option.isSome(running) ? repositoryBatches.get(running.value) : undefined;
        const unfinished =
          replaced?.cwds.filter((cwd) => !replaced.finished.has(cwd) && !cwds.includes(cwd)) ?? [];
        const batch = {
          cwds: unfinished.length === 0 ? cwds : [...cwds, ...unfinished],
          finished: new Set<string>(),
        };
        const fiber = yield* Effect.forEach(
          batch.cwds,
          (cwd) =>
            vcsStatus.refreshLocalStatus(cwd).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to refresh repository status after run completion", {
                  threadId,
                  cwd,
                  detail: error.message,
                }),
              ),
              Effect.andThen(Effect.sync(() => batch.finished.add(cwd))),
            ),
          { concurrency: REPOSITORY_REFRESH_CONCURRENCY, discard: true },
        ).pipe(FiberMap.run(repositoryRefreshes, threadId));
        repositoryBatches.set(fiber, batch);
      }),
      refresh: Effect.fn("RunFinalizationService.refresh")(
        function* ({ cwd, threadId, runId }) {
          const [, local] = yield* Effect.all(
            [workspaceEntries.refresh(cwd, "passive"), vcsStatus.refreshLocalStatus(cwd)],
            { concurrency: "unbounded" },
          );
          const thread = yield* projections.getThreadShell(threadId);
          if (!thread) return;
          // Forge discovery probes can take seconds; like the PR lookup, the next turn must not wait.
          yield* refreshMissingRepositoryIdentity(thread.projectId).pipe(
            FiberMap.run(identityRefreshes, thread.projectId),
          );
          if (
            !shouldRefreshPullRequestStatus({
              refName: local.refName,
              isDefaultRef: local.isDefaultRef,
              threadBranch: thread.branch,
              activeRunId: thread.activeRunId,
              completedRunId: runId,
            })
          ) {
            return;
          }
          // The forge CLI can take minutes, so the next turn must not wait for it. A newer
          // turn's lookup replaces a running one instead of queueing behind the cwd's lock.
          yield* vcsStatus.refreshPullRequestStatus(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to refresh pull request status after run completion", {
                threadId,
                cwd,
                detail: error.message,
              }),
            ),
            FiberMap.run(pullRequestLookups, cwd),
          );
        },
        (effect, { cwd }) =>
          effect.pipe(Effect.mapError((cause) => new RunFinalizationRefreshError({ cwd, cause }))),
      ),
    };
  }),
);
