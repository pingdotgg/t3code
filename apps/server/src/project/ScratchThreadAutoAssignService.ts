import {
  CommandId,
  isDelegatedAppThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import { detectScratchThreadRepository, spellPathViaHome } from "./ScratchThreadRepoDetector.ts";
import * as ThreadWorkspaceService from "./ThreadWorkspaceService.ts";

const CHECKPOINT_SETTLE_WAIT = Duration.seconds(60);

function boundedFailureTag(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (typeof squashed === "object" && squashed !== null) {
    const raw =
      "_tag" in squashed && typeof squashed._tag === "string"
        ? squashed._tag
        : squashed instanceof Error
          ? squashed.name
          : "";
    const clean = raw.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
    if (clean) {
      return clean;
    }
  }
  return "unknown";
}

export interface ScratchThreadAutoAssignOptions {
  readonly excludedTempRoots?: ReadonlyArray<string>;
}

export class ScratchThreadAutoAssignService extends Context.Service<
  ScratchThreadAutoAssignService,
  {
    readonly start: () => Effect.Effect<void>;
    readonly evaluateThread: (input: {
      readonly threadId: ThreadId;
      readonly completedRunId: RunId;
    }) => Effect.Effect<{ readonly moved: boolean; readonly projectId?: ProjectId | undefined }>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/project/ScratchThreadAutoAssignService") {}

const make = Effect.fn("ScratchThreadAutoAssignService.make")(function* (
  options?: ScratchThreadAutoAssignOptions,
) {
  const scope = yield* Effect.scope;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threadWorkspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const fibers = yield* FiberMap.make<ThreadId, void, never>();
  const inFlightRuns = new Map<ThreadId, RunId>();

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => pathApi.resolve(target)));

  const awaitCheckpointCaptureClear = Effect.fn(
    "ScratchThreadAutoAssignService.awaitCheckpointCaptureClear",
  )(function* (threadId: ThreadId) {
    let records = yield* threads.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
      turnItemTypes: [],
    });
    let blocker = yield* threads.getWorkspaceMoveBlocker(records);
    while (blocker === "checkpoint-capture") {
      const settled = yield* threads.awaitUnsettledCheckpointCaptures(threadId).pipe(
        Effect.as(true),
        Effect.timeoutOption(CHECKPOINT_SETTLE_WAIT),
        Effect.map((opt) => Option.getOrElse(opt, () => false)),
      );
      if (!settled) {
        yield* Effect.logWarning("scratch-thread-auto-assign.checkpoint-timeout", { threadId });
        return false;
      }
      records = yield* threads.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      });
      blocker = yield* threads.getWorkspaceMoveBlocker(records);
    }
    return blocker === null;
  });

  const resolveOrCreateTargetProject = Effect.fn(
    "ScratchThreadAutoAssignService.resolveOrCreateTargetProject",
  )(function* (input: {
    readonly scratchProjectId: ProjectId;
    readonly root: string;
    readonly projectTitle: string;
  }) {
    const scratchRow = yield* projects.getById(input.scratchProjectId);
    if (
      Option.isNone(scratchRow) ||
      scratchRow.value.archivedAt !== null ||
      scratchRow.value.deletedAt !== null
    ) {
      return null;
    }

    const targetKey = normalizeProjectPathForComparison(input.root);
    const shells = yield* projects.listShells();
    const activeMatches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
    let hasArchivedMatch = false;
    for (const projectShell of shells) {
      const resolved = yield* realPath(projectShell.workspaceRoot);
      if (normalizeProjectPathForComparison(resolved) !== targetKey) {
        continue;
      }
      if (projectShell.archivedAt == null) {
        activeMatches.push({ id: projectShell.id, title: projectShell.title });
      } else {
        hasArchivedMatch = true;
      }
    }

    if (activeMatches.length === 1) {
      return activeMatches[0]!;
    }
    if (activeMatches.length > 1 || hasArchivedMatch) {
      return null;
    }

    const homeDir = yield* HostProcess.HomeDirectory;
    const realHomeDir = yield* realPath(homeDir);
    const workspaceRoot = spellPathViaHome(input.root, homeDir, realHomeDir, pathApi);
    const id = yield* random.uuidV4();
    const created = yield* projects
      .create({
        commandId: CommandId.make(`scratch-auto-assign-project:${id}`),
        projectId: ProjectId.make(id),
        title: input.projectTitle,
        workspaceRoot,
      })
      .pipe(
        Effect.map((row) => ({ id: row.id, title: row.title })),
        Effect.catchTags({
          ProjectConflictError: (conflict) =>
            projects.getById(conflict.conflictingProjectId).pipe(
              Effect.flatMap((existing) =>
                Effect.gen(function* () {
                  if (Option.isNone(existing)) return null;
                  const row = existing.value;
                  if (row.archivedAt !== null || row.deletedAt !== null) return null;
                  const resolved = yield* realPath(row.workspaceRoot);
                  return normalizeProjectPathForComparison(resolved) === targetKey
                    ? { id: row.id, title: row.title }
                    : null;
                }),
              ),
            ),
        }),
      );
    return created;
  });

  const isEligibleCompletedState = Effect.fn(
    "ScratchThreadAutoAssignService.isEligibleCompletedState",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly completedRunId: RunId;
    readonly expectedProjectId: ProjectId;
    readonly expectedWorktreePath: string;
    readonly records?: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">;
  }) {
    const records =
      input.records ??
      (yield* threads.getThreadRecords(input.threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      }));
    if (
      records.thread.projectId !== input.expectedProjectId ||
      records.thread.worktreePath !== input.expectedWorktreePath ||
      records.thread.deletedAt !== null ||
      records.thread.archivedAt !== null ||
      (yield* threads.getWorkspaceMoveBlocker(records)) !== null
    ) {
      return null;
    }
    const latestRun = records.runs.reduce<(typeof records.runs)[number] | undefined>(
      (best, run) => (best === undefined || run.ordinal > best.ordinal ? run : best),
      undefined,
    );
    if (
      latestRun === undefined ||
      latestRun.status !== "completed" ||
      latestRun.id !== input.completedRunId
    ) {
      return null;
    }
    return latestRun;
  });

  const evaluateThreadUnlocked = Effect.fn("ScratchThreadAutoAssignService.evaluateThreadUnlocked")(
    function* (input: { readonly threadId: ThreadId; readonly completedRunId: RunId }) {
      const settings = yield* serverSettings.getSettings;
      if (!settings.autoAssignScratchThreads) {
        return { moved: false };
      }

      const shell = yield* threads.getThreadShell(input.threadId);
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        isDelegatedAppThread(shell) ||
        shell.handoff?.state === "pending" ||
        shell.handoff?.state === "departing" ||
        shell.handoff?.state === "departed" ||
        shell.worktreePath === null ||
        !(yield* managedFolders.isScratchProject(shell.projectId))
      ) {
        return { moved: false };
      }

      const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
      if (scratchRoot === undefined) {
        return { moved: false };
      }
      const realScratchRoot = yield* realPath(scratchRoot);
      const realParent = yield* realPath(pathApi.dirname(shell.worktreePath));
      if (
        normalizeProjectPathForComparison(realParent) !==
        normalizeProjectPathForComparison(realScratchRoot)
      ) {
        return { moved: false };
      }

      if (!(yield* awaitCheckpointCaptureClear(input.threadId))) {
        return { moved: false };
      }

      const full = yield* threads.getThreadRecords(
        input.threadId,
        ["runs", "attempts", "turnItems", "runtimeRequests"],
        { turnItemTypes: ["file_change", "command_execution"], turnItemStatuses: ["completed"] },
      );
      const latestRun = yield* isEligibleCompletedState({
        threadId: input.threadId,
        completedRunId: input.completedRunId,
        expectedProjectId: shell.projectId,
        expectedWorktreePath: shell.worktreePath,
        records: full,
      });
      if (latestRun === null) {
        return { moved: false };
      }

      const isVisibleItem = createOrchestrationV2TurnItemVisibility({
        runs: full.runs,
        attempts: full.attempts,
        items: full.turnItems,
      });
      const detected = yield* detectScratchThreadRepository({
        turnItems: full.turnItems.filter(isVisibleItem),
        latestRunId: latestRun.id,
        pullRequests: visibleThreadPullRequests(full.thread.pullRequests ?? []),
        scratchRoot: realScratchRoot,
        ...(options?.excludedTempRoots === undefined
          ? {}
          : { excludedTempRoots: options.excludedTempRoots }),
        isManagedWorktreePath,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathApi),
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      );
      if (detected === null) {
        return { moved: false };
      }

      // Re-verify toggle and thread state right before creating or moving into a project.
      if (!(yield* serverSettings.getSettings).autoAssignScratchThreads) {
        return { moved: false };
      }
      if (
        (yield* isEligibleCompletedState({
          threadId: input.threadId,
          completedRunId: input.completedRunId,
          expectedProjectId: shell.projectId,
          expectedWorktreePath: shell.worktreePath,
        })) === null
      ) {
        return { moved: false };
      }

      const targetProject = yield* resolveOrCreateTargetProject({
        scratchProjectId: full.thread.projectId,
        root: detected.root,
        projectTitle: detected.projectTitle,
      });
      if (targetProject === null) {
        return { moved: false };
      }

      const moved = yield* threadWorkspace.moveWorkspace({
        threadId: input.threadId,
        target: { type: "project", projectId: targetProject.id },
        expectedProjectId: full.thread.projectId,
        expectedWorktreePath: full.thread.worktreePath,
        preservePendingDeferredMove: true,
      });
      const movedReal = yield* realPath(moved.cwd);
      if (
        normalizeProjectPathForComparison(movedReal) !==
        normalizeProjectPathForComparison(detected.root)
      ) {
        yield* Effect.logWarning("scratch-thread-auto-assign.unexpected-destination", {
          threadId: input.threadId,
          projectId: targetProject.id,
          expected: detected.root,
          actual: movedReal,
        });
      }
      yield* Effect.logInfo("scratch-thread-auto-assign.moved", {
        threadId: input.threadId,
        projectId: targetProject.id,
        title: targetProject.title,
        repository: detected.repository,
      });
      return { moved: true, projectId: targetProject.id };
    },
  );

  const evaluateThread: ScratchThreadAutoAssignService["Service"]["evaluateThread"] = Effect.fn(
    "ScratchThreadAutoAssignService.evaluateThread",
  )(
    (input) =>
      evaluateThreadUnlocked(input).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("scratch-thread-auto-assign.skipped", {
                threadId: input.threadId,
                completedRunId: input.completedRunId,
                errorTag: boundedFailureTag(cause),
              }).pipe(Effect.as({ moved: false })),
        ),
      ),
    (effect, input) => threadLocks.withLock(input.threadId, effect),
  );

  const start: ScratchThreadAutoAssignService["Service"]["start"] = Effect.fn(
    "ScratchThreadAutoAssignService.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type !== "run.updated" || event.payload.status !== "completed") {
          return Effect.void;
        }
        const threadId = event.threadId;
        const runId = event.payload.id;
        if (inFlightRuns.get(threadId) === runId) {
          return Effect.void;
        }
        inFlightRuns.set(threadId, runId);
        return FiberMap.run(
          fibers,
          threadId,
          evaluateThread({ threadId, completedRunId: runId }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (inFlightRuns.get(threadId) === runId) {
                  inFlightRuns.delete(threadId);
                }
              }),
            ),
            Effect.asVoid,
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("scratch-thread-auto-assign.stream-failed", {
                errorTag: boundedFailureTag(cause),
              }),
        ),
      ),
    ).pipe(Effect.provideService(Scope.Scope, scope));
  });

  return ScratchThreadAutoAssignService.of({
    start,
    evaluateThread,
    drain: FiberMap.awaitEmpty(fibers),
  });
});

export const layerWithOptions = (options?: ScratchThreadAutoAssignOptions) =>
  Layer.effect(ScratchThreadAutoAssignService, make(options));

export const layer = layerWithOptions();
