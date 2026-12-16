import {
  PipelineError,
  PipelineId,
  pipelineDefinitionIssues,
  type OrchestrationV2Actor,
  type PipelineDefinition,
  type PipelineDeleteInput,
  type PipelineDeleteResult,
  type PipelineListResult,
  type PipelineMutationResult,
  type PipelineRun,
  type PipelineRunCancelInput,
  type PipelineRunId,
  type PipelineRunResult,
  type PipelineRevisionAuthor,
  type PipelineRunRerunInput,
  type PipelineRunReviseInput,
  type ThreadId,
  type PipelineRunRetryInput,
  type PipelineRunSetPauseBeforeInput,
  type PipelineRunStartInput,
  type PipelineRunStepActionInput,
  type PipelineRunsLiveResult,
  type PipelineRunSubscribeInput,
  type PipelineRunSummary,
  type PipelineUpsertInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  PIPELINE_STARTERS,
  pipelineStarterFingerprint,
  withStarterRuntimeMode,
  type PipelineStarter,
} from "@t3tools/shared/pipelineStarters";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { makePipelineRunner, pipelineError } from "./pipelineRunner.ts";
import * as PipelineStore from "./PipelineStore.ts";

/** A create with a commandId saves to this id, so a replay resolves to the same row. */
export const pipelineIdForCommand = (commandId: string) => PipelineId.make(`pipeline:${commandId}`);

export class PipelineService extends Context.Service<
  PipelineService,
  {
    readonly list: () => Effect.Effect<PipelineListResult, PipelineError>;
    readonly subscribeList: () => Stream.Stream<PipelineListResult, PipelineError>;
    readonly upsert: (
      input: PipelineUpsertInput,
    ) => Effect.Effect<PipelineMutationResult, PipelineError>;
    readonly delete: (
      input: PipelineDeleteInput,
    ) => Effect.Effect<PipelineDeleteResult, PipelineError>;
    readonly start: (
      input: PipelineRunStartInput,
      options?: {
        readonly createdBy?: OrchestrationV2Actor;
        readonly modeLimit?: DispatchModes;
      },
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    readonly getRun: (runId: PipelineRunId) => Effect.Effect<PipelineRun, PipelineError>;
    readonly listRunIds: PipelineStore.PipelineStore["Service"]["listRunIds"];
    readonly subscribeRun: (
      input: PipelineRunSubscribeInput,
    ) => Stream.Stream<PipelineRunResult, PipelineError>;
    /** Every running or paused run, re-emitted whenever any run changes. */
    readonly subscribeLiveRuns: () => Stream.Stream<PipelineRunsLiveResult, PipelineError>;
    readonly continueRun: (
      input: PipelineRunStepActionInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    readonly retryStep: (
      input: PipelineRunRetryInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    readonly skipStep: (
      input: PipelineRunStepActionInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    /** A step agent's explicit result; only the thread of the step's latest attempt may call it. */
    readonly handoffStep: (input: {
      readonly runId: PipelineRunId;
      readonly threadId: ThreadId;
      readonly output: string;
    }) => Effect.Effect<PipelineRunResult, PipelineError>;
    /** A step agent's out-of-scope user request, posted to the run's coordinator; any run status. */
    readonly escalateToCoordinator: (input: {
      readonly runId: PipelineRunId;
      readonly threadId: ThreadId;
      readonly stepLink: string;
      readonly request: string;
      readonly reason: string;
    }) => Effect.Effect<
      { readonly runId: PipelineRunId; readonly coordinatorThreadId: ThreadId },
      PipelineError
    >;
    readonly rerunFromStep: (
      input: PipelineRunRerunInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    /** Feedback to an earlier step; later steps redo their work. See the runner for the rules. */
    readonly reviseStep: (
      input: PipelineRunReviseInput & { readonly author: PipelineRevisionAuthor },
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    readonly cancel: (
      input: PipelineRunCancelInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
    readonly setStepPauseBefore: (
      input: PipelineRunSetPauseBeforeInput,
    ) => Effect.Effect<PipelineRunResult, PipelineError>;
  }
>()("t3/pipelines/PipelineService") {}

export const layerWithStarters = (
  starters: ReadonlyArray<PipelineStarter>,
): Layer.Layer<
  PipelineService,
  never,
  | PipelineStore.PipelineStore
  | SecureRandom.SecureRandom
  | Digest.Digest
  | ThreadLaunchService.ThreadLaunchService
  | ThreadManagementService.ThreadManagementService
  | ThreadIssueService.ThreadIssueService
  | IdAllocator.IdAllocatorV2
  | ServerSettings.ServerSettingsService
  | CheckpointStore.CheckpointStore
  | TaskFolderStore.TaskFolderStore
  | ProviderRegistry.ProviderRegistry
  | ServerConfig.ServerConfig
  | DocumentText.DocumentText
  | FileSystem.FileSystem
  | Path.Path
> =>
  Layer.effect(
    PipelineService,
    Effect.gen(function* () {
      const store = yield* PipelineStore.PipelineStore;
      const random = yield* SecureRandom.SecureRandom;
      const serverSettings = yield* ServerSettings.ServerSettingsService;

      // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
      const defsChanged = yield* PubSub.sliding<void>(1);
      const notifyDefsChanged = PubSub.publish(defsChanged, undefined).pipe(Effect.asVoid);
      // Run subscribers filter by id, so every change must be delivered.
      const runChanged = yield* PubSub.unbounded<PipelineRunId>();
      const runner = yield* makePipelineRunner((runId) =>
        PubSub.publish(runChanged, runId).pipe(Effect.asVoid),
      );

      const list: PipelineService["Service"]["list"] = () =>
        store.listDefinitions().pipe(Effect.map((pipelines) => ({ pipelines })));

      const subscribeList: PipelineService["Service"]["subscribeList"] = () =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Subscribe before reading to buffer concurrent changes.
            const subscription = yield* PubSub.subscribe(defsChanged);
            return Stream.concat(
              Stream.fromEffect(list()),
              Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
            );
          }),
        );

      const upsert: PipelineService["Service"]["upsert"] = Effect.fn("PipelineService.upsert")(
        function* (input) {
          // The wire schema already enforces this; direct callers (MCP, tests) skip the schema.
          const issue = pipelineDefinitionIssues(input.steps)[0];
          if (issue !== undefined) return yield* pipelineError(issue.message);

          const now = DateTime.formatIso(yield* DateTime.now);
          const uuid =
            input.id !== undefined || input.commandId !== undefined ? null : yield* random.uuidV4();
          const id =
            input.id ??
            (input.commandId === undefined
              ? PipelineId.make(`pipeline:${uuid}`)
              : pipelineIdForCommand(input.commandId));

          const existing = yield* store.getDefinition(id);
          if (existing === null && input.requireExisting === true) {
            return yield* pipelineError("Pipeline not found.", { pipelineId: id });
          }
          const definition: PipelineDefinition = {
            id,
            name: input.name,
            steps: input.steps,
            promptOptional: input.promptOptional ?? existing?.promptOptional ?? false,
            defaultPrompt: input.defaultPrompt ?? existing?.defaultPrompt ?? "",
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
          // The update is checked in the write, so an edit cannot undo a concurrent delete.
          const saved =
            existing === null
              ? yield* insertOrUpdate(definition)
              : yield* store.updateDefinition(definition);
          if (!saved) return yield* pipelineError("Pipeline not found.", { pipelineId: id });
          yield* notifyDefsChanged;
          return { pipeline: (yield* store.getDefinition(id)) ?? definition };
        },
      );

      // A concurrent replay of the same create can win the insert; fall back to the update path.
      const insertOrUpdate = Effect.fn("PipelineService.insertOrUpdate")(function* (
        definition: PipelineDefinition,
      ) {
        return yield* store.insertDefinition(definition).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            store
              .getDefinition(definition.id)
              .pipe(
                Effect.flatMap((current) =>
                  current === null ? Effect.fail(error) : store.updateDefinition(definition),
                ),
              ),
          ),
        );
      });

      const deleteDefinition: PipelineService["Service"]["delete"] = Effect.fn(
        "PipelineService.delete",
      )(function* (input) {
        const deleted = yield* store.deleteDefinition(input.id);
        if (!deleted) return yield* pipelineError("Pipeline not found.", { pipelineId: input.id });
        yield* notifyDefsChanged;
        return { id: input.id };
      });

      const getRun: PipelineService["Service"]["getRun"] = Effect.fn("PipelineService.getRun")(
        function* (runId) {
          const run = yield* store.getRun(runId);
          if (run === null) return yield* pipelineError("Pipeline run not found.", { runId });
          return run;
        },
      );

      const subscribeRun: PipelineService["Service"]["subscribeRun"] = (input) =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Subscribe before reading to buffer concurrent changes.
            const subscription = yield* PubSub.subscribe(runChanged);
            const current = getRun(input.runId).pipe(Effect.map((run) => ({ run })));
            return Stream.concat(
              Stream.fromEffect(current),
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((runId) => runId === input.runId),
                Stream.mapEffect(() => current),
              ),
            );
          }),
        );

      const summarize = (run: PipelineRun): PipelineRunSummary => ({
        id: run.id,
        parentThreadId: run.parentThreadId,
        name: run.definition.name,
        status: run.status,
        pauseReason: run.pauseReason,
        currentStepIndex: run.currentStepIndex,
        steps: run.steps.map((step) => ({
          stepId: step.stepId,
          name:
            run.definition.steps.find((candidate) => candidate.id === step.stepId)?.name ??
            step.stepId,
          status: step.status,
          childThreadId: step.childThreadId,
        })),
      });

      const liveRuns = Effect.fn("PipelineService.liveRuns")(function* () {
        const runIds = yield* store.listRunIdsByStatus(["running", "paused"]);
        const runs = yield* Effect.forEach(runIds, (runId) =>
          store.getRun(runId).pipe(
            // One corrupt run must not hide the others.
            Effect.catch((error) =>
              Effect.logWarning("Skipping unreadable pipeline run", { runId, error }).pipe(
                Effect.as(null),
              ),
            ),
          ),
        );
        return {
          runs: runs.flatMap((run) =>
            run !== null && (run.status === "running" || run.status === "paused")
              ? [summarize(run)]
              : [],
          ),
        } satisfies PipelineRunsLiveResult;
      });

      const subscribeLiveRuns: PipelineService["Service"]["subscribeLiveRuns"] = () =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Subscribe before reading to buffer concurrent changes.
            const subscription = yield* PubSub.subscribe(runChanged);
            return Stream.concat(
              Stream.fromEffect(liveRuns()),
              Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => liveRuns())),
            ).pipe(Stream.changes);
          }),
        );

      const upgradeStarterCopy = Effect.fn("PipelineService.upgradeStarterCopy")(function* (
        existing: PipelineDefinition,
      ) {
        const fingerprint = pipelineStarterFingerprint(existing.steps);
        const starter = starters.find((candidate) =>
          candidate.previousFingerprints?.includes(fingerprint),
        );
        if (starter === undefined) return false;
        const { defaultRuntimeMode } = yield* serverSettings.getSettings;
        // Keep the runtime mode each step was saved with; it is this server's, not the starter's.
        const modes = new Map(existing.steps.map((step) => [step.id, step.runtimeMode] as const));
        const steps = withStarterRuntimeMode(starter.steps, defaultRuntimeMode).map((step) => ({
          ...step,
          runtimeMode: modes.get(step.id) ?? step.runtimeMode,
        }));
        const updated = yield* store.updateDefinition({
          ...existing,
          steps,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        if (updated) {
          yield* Effect.logInfo("Upgraded unedited starter pipeline", {
            starterKey: starter.key,
            pipelineId: existing.id,
          });
        }
        return updated;
      });

      // Seeding is best effort: a failure must never keep the server from starting.
      const seeded = yield* Effect.forEach(starters, (starter) =>
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const { defaultRuntimeMode } = yield* serverSettings.getSettings;
          return yield* store.seedStarter({
            key: starter.key,
            definition: {
              id: PipelineId.make(`pipeline:starter:${starter.key}`),
              name: starter.name,
              steps: withStarterRuntimeMode(starter.steps, defaultRuntimeMode),
              promptOptional: starter.promptOptional ?? false,
              defaultPrompt: starter.defaultPrompt ?? "",
              createdAt: now,
              updatedAt: now,
            },
          });
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not seed starter pipeline", {
              starterKey: starter.key,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
      );
      // An unedited copy of an older starter version follows the starter, including copies made
      // from the template, which get their own ids. Best effort as well.
      const upgraded = yield* store.listDefinitions().pipe(
        Effect.flatMap((definitions) => Effect.forEach(definitions, upgradeStarterCopy)),
        Effect.map((results) => results.includes(true)),
        Effect.catch((cause) =>
          Effect.logWarning("Could not upgrade starter pipelines", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (seeded.includes(true) || upgraded) yield* notifyDefsChanged;

      yield* runner.startRecovery();

      return PipelineService.of({
        list,
        subscribeList,
        upsert,
        delete: deleteDefinition,
        start: runner.start,
        getRun,
        listRunIds: store.listRunIds,
        subscribeRun,
        subscribeLiveRuns,
        continueRun: runner.continueRun,
        retryStep: runner.retryStep,
        skipStep: runner.skipStep,
        handoffStep: runner.handoffStep,
        escalateToCoordinator: runner.escalateToCoordinator,
        rerunFromStep: runner.rerunFromStep,
        reviseStep: runner.reviseStep,
        cancel: runner.cancel,
        setStepPauseBefore: runner.setStepPauseBefore,
      });
    }),
  );

export const layer = layerWithStarters(PIPELINE_STARTERS);
