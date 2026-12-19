// oxlint-disable effecttsgo/node-builtin-import -- mkfifo creates a real POSIX FIFO for the M1-R regression test
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_THREAD_CONTINUITY_CONFIG,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type RuntimeMode,
  type ThreadContinuityConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadContinuityService from "./ThreadContinuityService.ts";
import * as WorkspaceIsolation from "./WorkspaceIsolation.ts";

const EPOCH = DateTime.makeUnsafe("2026-12-19T12:00:00.000Z");
const PROJECT_ID = ProjectId.make("project-continuity-test");

class TestGitStubError extends Schema.TaggedError<TestGitStubError>()("TestGitStubError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

function makeHarness(options: { readonly name: string; readonly config?: ThreadContinuityConfig }) {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const interrupted: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];
  const forceStopped: Array<{ readonly threadId: ThreadId; readonly runId: RunId | undefined }> =
    [];
  const workingTree = {
    files: [] as Array<{
      readonly path: string;
      readonly insertions: number;
      readonly deletions: number;
    }>,
    filesDigest: "clean-digest",
    unreadable: false,
  };
  const databaseLayer = SqlitePersistence.layerMemory;
  const settings = {
    threadContinuity: options.config ?? DEFAULT_THREAD_CONTINUITY_CONFIG,
  };
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: options.name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings,
    },
  );

  // Intercept dispatch at the real ThreadManagementService boundary so we can assert
  // shadow-mode zero-dispatch and receipt replay without mocking internal services.
  const recordingThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        dispatch: (command) => {
          dispatched.push(command);
          return Effect.succeed({
            sequence: dispatched.length,
            storedEvents:
              command.type === "message.dispatch"
                ? [
                    {
                      event: {
                        type: "run.created",
                        payload: { id: `run-admitted-${dispatched.length}` },
                      },
                    },
                  ]
                : [],
          } as never);
        },
        interruptThread: (input) => {
          if (input.runId !== undefined) {
            interrupted.push({ threadId: input.threadId, runId: input.runId });
          }
          return Effect.succeed({ type: "no_active_run" } as const);
        },
        forceStopThread: (input) => {
          forceStopped.push({ threadId: input.threadId, runId: input.runId });
          return Effect.succeed({ outcome: "released", sharedWithThreadIds: [] } as const);
        },
      }),
    ),
  ).pipe(Layer.provide(baseRuntime));

  const stubGit = Layer.succeed(GitWorkflowService.GitWorkflowService, {
    repositoryRoot: (cwd: string) => Effect.succeed(cwd),
    headPath: (cwd: string) => Effect.succeed(`${cwd}/.git/worktrees/wt/HEAD`),
    invalidateLocalStatus: () => Effect.void,
    localStatus: () =>
      workingTree.unreadable
        ? Effect.fail(new TestGitStubError({ detail: "index.lock" }))
        : Effect.succeed({
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: "feat/search" as never,
            headSha: "sha-1" as never,
            hasWorkingTreeChanges: workingTree.files.length > 0,
            workingTree: {
              files: workingTree.files,
              fileCount: workingTree.files.length,
              filesDigest: workingTree.filesDigest as never,
              insertions: workingTree.files.reduce((sum, file) => sum + file.insertions, 0),
              deletions: workingTree.files.reduce((sum, file) => sum + file.deletions, 0),
            },
          }),
  } as unknown as GitWorkflowService.GitWorkflowService["Service"]);

  const stubProjects = Layer.succeed(ProjectService.ProjectService, {
    snapshot: Effect.succeed({
      projects: [
        {
          id: PROJECT_ID,
          title: "mncode",
          workspaceRoot: "/work/main",
          defaultModelSelection: null,
          scripts: [],
          createdAt: EPOCH,
          updatedAt: EPOCH,
          deletedAt: null,
        },
      ],
    }),
  } as unknown as ProjectService.ProjectService["Service"]);

  const layerWorkspaceFolders = WorkspaceFolders.layer.pipe(
    Layer.provideMerge(TaskFolderStore.layer),
    Layer.provide(
      Layer.mergeAll(
        ProjectStore.layer,
        GitVcsDriver.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "continuity-" })),
        ),
      ),
    ),
    Layer.provide(Layer.mergeAll(databaseLayer, NodeServices.layer, NodeCrypto.layer)),
  );

  const serviceDeps = Layer.mergeAll(
    baseRuntime,
    databaseLayer,
    ServerSettings.layerTest(settings),
    recordingThreads,
    stubGit,
    stubProjects,
    layerWorkspaceFolders,
    NodeFileSystem.layer,
  );

  return {
    dispatched,
    interrupted,
    forceStopped,
    workingTree,
    layer: ThreadContinuityService.layer.pipe(Layer.provideMerge(serviceDeps)),
  };
}

function seedThreadWithCompletedRun(
  id: string,
  options?: {
    readonly runtimeMode?: RuntimeMode;
    readonly omitAssistantMessage?: boolean;
    readonly worktreePath?: string;
  },
) {
  const threadId = ThreadId.make(id);
  const runId = RunId.make(`run-${id}-1`);
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const thread = makeThread(threadId, EPOCH, {
      projectId: PROJECT_ID,
      title: `Thread ${id}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: options?.runtimeMode ?? "approval-required",
      worktreePath: (options?.worktreePath ?? `/work/${id}`) as never,
      branch: "feat/search" as never,
    });
    const run = makeRun(threadId, runId, EPOCH, {
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "completed",
      completedAt: EPOCH,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent(`event:${id}:thread`, thread, EPOCH),
        runEvent(`event:${id}:run`, "run.created", run, EPOCH),
      ],
    });
    if (options?.omitAssistantMessage !== true) {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${`msg-${id}-1`},
          ${id},
          ${`run-${id}-1`},
          NULL,
          'assistant',
          0,
          '2026-12-19T12:00:00.500Z',
          '2026-12-19T12:00:00.500Z',
          ${JSON.stringify({ text: "Completed local inspection and ready for the authorized verification step." })}
        )
      `;
    }
  });
}

describe("ThreadContinuityService", () => {
  it.effect(
    "defaults to shadow mode with zero dispatches and deduplicates repeated evaluations by causalKey",
    () => {
      const harness = makeHarness({ name: "continuity-shadow" });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t1");
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t1"),
          objective: "Fix search folding",
          exitCriteria: "Search tests pass",
          nextStep: "Run search tests",
          allowedAction: "verify_only",
        });

        const first = yield* continuity.evaluateAll({ dryRun: false });
        expect(first.mode).toBe("shadow");
        expect(first.eligibleCount).toBe(1);
        expect(first.admittedCount).toBe(0);
        expect(first.recordedDecisions).toBe(1);
        expect(harness.dispatched).toHaveLength(0);

        const second = yield* continuity.evaluateAll({ dryRun: false });
        expect(second.recordedDecisions).toBe(0);
        expect(harness.dispatched).toHaveLength(0);

        const audit = yield* continuity.listAudit({ threadId: ThreadId.make("t1") });
        expect(audit.decisions).toHaveLength(1);
        const updated = yield* continuity.recordFeedback({
          decisionId: audit.decisions[0]!.decisionId,
          verdict: "should_have_continued",
          note: "Verified safe in shadow",
        });
        expect(updated.feedbackVerdict).toBe("should_have_continued");
        const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t1") });
        expect(snap.items[0]?.contract?.status).toBe("active");
        expect(snap.items[0]?.contract?.attemptsUsed).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "enforces cost cap, single-slot concurrency, receipt reuse, and lease release on terminal run in pilot mode",
    () => {
      const harness = makeHarness({
        name: "continuity-pilot-slot",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
          maxConcurrentPerEnvironment: 1,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t1");
        yield* seedThreadWithCompletedRun("t2");
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        for (const id of ["t1", "t2"]) {
          yield* continuity.upsertContract({
            threadId: ThreadId.make(id),
            objective: `Obj ${id}`,
            exitCriteria: "Tests pass",
            nextStep: "Run tests",
            allowedAction: "verify_only",
          });
        }

        const admitted1 = yield* continuity.admitOnce({
          threadId: ThreadId.make("t1"),
          expectedRunId: RunId.make("run-t1-1"),
          dryRun: false,
        });
        expect(admitted1.accepted).toBe(true);
        expect(admitted1.outcome).toBe("pilot_admitted");
        expect(harness.dispatched).toHaveLength(1);

        // Replaying the same (thread, contract, rev, observedRunId) returns the stored receipt.
        const replay = yield* continuity.admitOnce({
          threadId: ThreadId.make("t1"),
          expectedRunId: RunId.make("run-t1-1"),
          dryRun: false,
        });
        expect(replay.reusedReceipt).toBe(true);
        expect(harness.dispatched).toHaveLength(1);

        // Second thread waits while the single environment slot is occupied.
        const blocked2 = yield* continuity.admitOnce({
          threadId: ThreadId.make("t2"),
          expectedRunId: RunId.make("run-t2-1"),
          dryRun: false,
        });
        expect(blocked2.accepted).toBe(false);
        expect(blocked2.reason).toBe("environment_slot_busy");
        expect(harness.dispatched).toHaveLength(1);

        // Completing the first run releases its lease and records pilot_completed.
        yield* continuity.handleRunTerminal(
          ThreadId.make("t1"),
          admitted1.admittedRunId!,
          "completed",
        );
        const admitted2 = yield* continuity.admitOnce({
          threadId: ThreadId.make("t2"),
          expectedRunId: RunId.make("run-t2-1"),
          dryRun: false,
        });
        expect(admitted2.accepted).toBe(true);
        expect(harness.dispatched).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "refuses stale expectedRunId without dispatching and pauses contract + releases lease on manual stop",
    () => {
      const harness = makeHarness({
        name: "continuity-stop",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t1");
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t1"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });

        const stale = yield* continuity.admitOnce({
          threadId: ThreadId.make("t1"),
          expectedRunId: RunId.make("run-old"),
          dryRun: false,
        });
        expect(stale.accepted).toBe(false);
        expect(stale.reason).toBe("newer_run_started");
        expect(harness.dispatched).toHaveLength(0);

        const admitted = yield* continuity.admitOnce({
          threadId: ThreadId.make("t1"),
          expectedRunId: RunId.make("run-t1-1"),
          dryRun: false,
        });
        expect(admitted.accepted).toBe(true);

        yield* continuity.handleStopEvent(ThreadId.make("t1"), admitted.admittedRunId, {
          terminal: false,
        });
        const midStop = yield* continuity.getSnapshot({ threadId: ThreadId.make("t1") });
        // Non-terminal interrupt requests retain bound leases until run termination.
        expect(midStop.activePilotCount).toBe(1);
        expect(midStop.items[0]?.contract?.status).toBe("paused");
        expect(midStop.items[0]?.contract?.revocationGeneration).toBe(1);
        expect(midStop.items[0]?.lastDecisionOutcome).toBe("pilot_stopped_by_user");

        yield* continuity.handleStopEvent(ThreadId.make("t1"), admitted.admittedRunId, {
          terminal: true,
        });
        const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t1") });
        expect(snap.activePilotCount).toBe(0);
        expect(snap.items[0]?.contract?.status).toBe("paused");
        expect(snap.items[0]?.lastDecisionOutcome).toBe("pilot_stopped_by_user");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "vetoes admission from persisted assistant free-text messages even when shell.latestVisibleMessage is null",
    () => {
      const harness = makeHarness({
        name: "continuity-db-freetext",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-ask");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-ask-1',
            't-ask',
            'run-t-ask-1',
            NULL,
            'assistant',
            0,
            '2026-12-19T12:00:01.000Z',
            '2026-12-19T12:00:01.000Z',
            ${JSON.stringify({ text: "Should I push to main?" })}
          )
        `;
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-ask"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });

        const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-ask") });
        expect(snap.items[0]?.destination).toBe("needs_you");
        expect(snap.items[0]?.primaryReason).toBe("free_text_question_or_external");

        const admitted = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-ask"),
          expectedRunId: RunId.make("run-t-ask-1"),
          dryRun: false,
        });
        expect(admitted.accepted).toBe(false);
        expect(admitted.reason).toBe("free_text_question_or_external");
        expect(harness.dispatched).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("enforces per-contract USD cost caps from persisted provider turn token usage", () => {
    const harness = makeHarness({
      name: "continuity-cost-cap",
      config: {
        ...DEFAULT_THREAD_CONTINUITY_CONFIG,
        mode: "pilot",
        maxCostUsdPerObjective: 10,
      },
    });
    return Effect.gen(function* () {
      yield* seedThreadWithCompletedRun("t-cost");
      const sql = yield* SqlClient.SqlClient;
      const continuity = yield* ThreadContinuityService.ThreadContinuityService;
      yield* continuity.upsertContract({
        threadId: ThreadId.make("t-cost"),
        objective: "Obj",
        exitCriteria: "Done",
        nextStep: "Verify",
        allowedAction: "verify_only",
        maxCostUsd: 1,
      });

      // Insert a run attempt + provider turn after contract creation whose ceiling cost exceeds $1.
      yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-t-cost-2', 't-cost', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
      yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-t-cost-2', 't-cost', 'run-t-cost-2', 1, 'node-1', 'codex', 'pth-1', 'pt-t-cost-2', 'completed', '{}'
          )
        `;
      yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-t-cost-2', 't-cost', 'pth-1', 'node-1', 'att-t-cost-2', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: {
                usageStatus: "complete",
                inputTokens: 100_000,
                outputTokens: 20_000,
              },
            })}
          )
        `;
      yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-t-cost-2', 't-cost', 'run-t-cost-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;

      const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-cost") });
      expect(snap.items[0]?.destination).toBe("needs_you");
      expect(snap.items[0]?.primaryReason).toBe("budget_or_time_exhausted");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "resumes paused contracts preserving revision and attemptsUsed while rejecting resume on revoked contracts",
    () => {
      const harness = makeHarness({
        name: "continuity-pause-resume",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
          maxAutoResumesPerObjective: 2,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-pr");
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        const created = yield* continuity.upsertContract({
          threadId: ThreadId.make("t-pr"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
          maxAutoResumes: 2,
        });
        expect(created.revision).toBe(1);

        const admitted = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-pr"),
          expectedRunId: RunId.make("run-t-pr-1"),
          dryRun: false,
        });
        expect(admitted.accepted).toBe(true);

        const paused = yield* continuity.revokeContract({
          threadId: ThreadId.make("t-pr"),
          status: "paused",
        });
        expect(paused.status).toBe("paused");
        expect(paused.attemptsUsed).toBe(1);

        const resumed = yield* continuity.revokeContract({
          threadId: ThreadId.make("t-pr"),
          status: "active",
        });
        expect(resumed.status).toBe("active");
        expect(resumed.revision).toBe(1);
        expect(resumed.attemptsUsed).toBe(1);

        yield* continuity.revokeContract({
          threadId: ThreadId.make("t-pr"),
          status: "revoked",
        });
        const resumeRevoked = yield* continuity
          .revokeContract({
            threadId: ThreadId.make("t-pr"),
            status: "active",
          })
          .pipe(Effect.result);
        expect(resumeRevoked._tag).toBe("Failure");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "hashes symlinks and FIFOs without following/blocking and detects same-length regular file edits safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-m1-" });
        const regularPath = path.join(dir, "sample.txt");
        const largePath = path.join(dir, "large.bin");
        const symlinkPath = path.join(dir, "zero-link");
        const fifoPath = path.join(dir, "pipe.fifo");
        yield* fs.writeFileString(regularPath, "alpha");
        yield* fs.writeFile(largePath, new Uint8Array(513 * 1_024));
        yield* fs.symlink("/dev/zero", symlinkPath);
        const files = [
          { path: "sample.txt", insertions: 1, deletions: 0 },
          { path: "large.bin", insertions: 1, deletions: 0 },
          { path: "zero-link", insertions: 0, deletions: 0 },
        ];
        const fifoCreated = yield* Effect.try({
          try: () => {
            NodeChildProcess.execFileSync("mkfifo", [fifoPath]);
            return true;
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (fifoCreated) {
          files.push({ path: "pipe.fifo", insertions: 0, deletions: 0 });
        }

        const isolation = yield* WorkspaceIsolation.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              NodeFileSystem.layer,
              Layer.succeed(GitWorkflowService.GitWorkflowService, {
                repositoryRoot: (cwd: string) => Effect.succeed(cwd),
                headPath: (cwd: string) => Effect.succeed(`${cwd}/.git/worktrees/wt/HEAD`),
                localStatus: () =>
                  Effect.succeed({
                    isRepo: true,
                    hasPrimaryRemote: false,
                    isDefaultRef: false,
                    refName: "feat/m1" as never,
                    headSha: "sha-m1" as never,
                    hasWorkingTreeChanges: true,
                    workingTree: {
                      files,
                      fileCount: files.length,
                      filesDigest: "ignored-when-root-present" as never,
                      insertions: 2,
                      deletions: 0,
                    },
                  }),
              } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
            ),
          ),
        );

        const first = yield* isolation.inspectWorkspace({
          threadId: ThreadId.make("t-m1"),
          effectiveCwd: dir,
          peerRoots: new Map(),
          activeLeases: new Map(),
        });
        expect(first.statusDigest).toMatch(/^[0-9a-f]{24}$/);

        yield* fs.writeFileString(regularPath, "bravo");
        const second = yield* isolation.inspectWorkspace({
          threadId: ThreadId.make("t-m1"),
          effectiveCwd: dir,
          peerRoots: new Map(),
          activeLeases: new Map(),
        });
        expect(second.statusDigest).toMatch(/^[0-9a-f]{24}$/);
        expect(second.statusDigest).not.toBe(first.statusDigest);
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer))),
  );

  it.effect(
    "fails closed on unmetered finished provider turns (P1) while permitting active and local turns",
    () => {
      const harness = makeHarness({
        name: "continuity-p1-unmetered",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 5,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-p1");
        const sql = yield* SqlClient.SqlClient;
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p1"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
          maxCostUsd: 2,
        });

        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-t-p1-2', 't-p1', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-t-p1-2', 't-p1', 'run-t-p1-2', 1, 'node-1', 'codex', 'pth-1', 'pt-t-p1-2', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-t-p1-2', 't-p1', 'pth-1', 'node-1', 'att-t-p1-2', 1, 'running', '2099-01-01T00:00:00.000Z', NULL, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-t-p1-2', 't-p1', 'run-t-p1-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;
        const runningSnap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-p1") });
        expect(runningSnap.items[0]?.primaryReason).not.toBe("incomplete_state");

        yield* sql`
          UPDATE orchestration_v2_projection_provider_turns
          SET payload_json = ${JSON.stringify({ turnTokenUsage: { localCommand: true, usageStatus: "unavailable" } })},
              status = 'completed'
          WHERE provider_turn_id = 'pt-t-p1-2'
        `;
        const localSnap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-p1") });
        expect(localSnap.items[0]?.primaryReason).not.toBe("incomplete_state");

        yield* sql`
          UPDATE orchestration_v2_projection_provider_turns
          SET payload_json = '{}',
              status = 'completed'
          WHERE provider_turn_id = 'pt-t-p1-2'
        `;
        const unmeteredSnap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-p1") });
        expect(unmeteredSnap.items[0]?.destination).toBe("waiting");
        expect(unmeteredSnap.items[0]?.primaryReason).toBe("incomplete_state");
        const refused = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-p1"),
          expectedRunId: RunId.make("run-t-p1-2"),
          dryRun: false,
        });
        expect(refused.accepted).toBe(false);
        expect(harness.dispatched).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "releases expired unbound leases without interrupting an unrelated active user run (P3)",
    () => {
      const harness = makeHarness({
        name: "continuity-p3-unbound",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-p3");
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        const contract = yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p3"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });

        const userRun = makeRun(ThreadId.make("t-p3"), RunId.make("run-user-active"), EPOCH, {
          providerInstanceId: ProviderInstanceId.make("codex"),
          ordinal: 2,
          status: "running",
        });
        yield* sink.write({
          events: [runEvent("event:t-p3:user-run", "run.created", userRun, EPOCH)],
        });
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const acquiredAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 120_000));
        const expiredAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000));
        yield* sql`
          INSERT INTO thread_continuity_workspace_leases (
            canonical_root, thread_id, contract_id, generation, admitted_run_id, acquired_at, expires_at, released_at
          ) VALUES (
            '/work/t-p3', 't-p3', ${contract.contractId}, 1, NULL, ${acquiredAt}, ${expiredAt}, NULL
          )
        `;

        yield* continuity.enforceActiveTimeouts();
        expect(harness.interrupted).toHaveLength(0);
        const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-p3") });
        expect(snap.activePilotCount).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "fails closed when assistant message is missing or mcp_approvals cannot be queried (P4)",
    () => {
      const harness = makeHarness({
        name: "continuity-p4-fail-closed",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-p4-msg", { omitAssistantMessage: true });
        yield* seedThreadWithCompletedRun("t-p4-sql");
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p4-msg"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p4-sql"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });

        const missingMsgSnap = yield* continuity.getSnapshot({
          threadId: ThreadId.make("t-p4-msg"),
        });
        expect(missingMsgSnap.items[0]?.destination).toBe("waiting");
        expect(missingMsgSnap.items[0]?.primaryReason).toBe("incomplete_state");

        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE mcp_approvals`;
        const sqlErrSnap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-p4-sql") });
        expect(sqlErrSnap.items[0]?.destination).toBe("waiting");
        expect(sqlErrSnap.items[0]?.primaryReason).toBe("incomplete_state");
        const refused = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-p4-sql"),
          expectedRunId: RunId.make("run-t-p4-sql-1"),
          dryRun: false,
        });
        expect(refused.accepted).toBe(false);
        expect(harness.dispatched).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "enforces full-access rejection, allowedPaths validation, and out-of-scope write blocking/pausing (P5)",
    () => {
      const harness = makeHarness({
        name: "continuity-p5-scope",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
          allowIsolatedWorktreeEdits: true,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-p5-full", { runtimeMode: "full-access" });
        yield* seedThreadWithCompletedRun("t-p5-scope", { runtimeMode: "auto-accept-edits" });
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;

        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p5-full"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        const fullRefused = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-p5-full"),
          expectedRunId: RunId.make("run-t-p5-full-1"),
          dryRun: false,
        });
        expect(fullRefused.accepted).toBe(false);
        expect(fullRefused.reason).toBe("provider_unsupported_for_pilot");

        const traversal = yield* continuity
          .upsertContract({
            threadId: ThreadId.make("t-p5-scope"),
            objective: "Obj",
            exitCriteria: "Done",
            nextStep: "Edit",
            allowedAction: "edit_and_verify",
            allowedPaths: ["../escape.ts"],
          })
          .pipe(Effect.result);
        expect(traversal._tag).toBe("Failure");

        const absolute = yield* continuity
          .upsertContract({
            threadId: ThreadId.make("t-p5-scope"),
            objective: "Obj",
            exitCriteria: "Done",
            nextStep: "Edit",
            allowedAction: "edit_and_verify",
            allowedPaths: ["/etc/passwd"],
          })
          .pipe(Effect.result);
        expect(absolute._tag).toBe("Failure");

        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p5-scope"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Edit",
          allowedAction: "edit_and_verify",
          allowedPaths: ["src/search.ts"],
        });

        // Admit while working tree is clean, then simulate an out-of-scope file edit during execution.
        const admitted = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-p5-scope"),
          expectedRunId: RunId.make("run-t-p5-scope-1"),
          dryRun: false,
        });
        expect(admitted.accepted).toBe(true);

        harness.workingTree.files = [{ path: "outside/secret.ts", insertions: 1, deletions: 0 }];
        const interrupted = yield* continuity.enforceActiveTimeouts();
        expect(interrupted).toBe(1);
        expect(harness.interrupted).toHaveLength(1);
        expect(harness.interrupted[0]?.runId).toBe(admitted.admittedRunId);

        const afterTimeout = yield* continuity.getSnapshot({
          threadId: ThreadId.make("t-p5-scope"),
        });
        expect(afterTimeout.items[0]?.contract?.status).toBe("paused");
        expect(afterTimeout.items[0]?.lastDecisionOutcome).toBe("pilot_budget_exceeded");

        // Reactivate contract and simulate completion with out-of-scope dirty file: terminal handler must pause it too.
        const renewed = yield* continuity.upsertContract({
          threadId: ThreadId.make("t-p5-scope"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Edit",
          allowedAction: "edit_and_verify",
          allowedPaths: ["src/search.ts"],
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE thread_continuity_workspace_leases
          SET contract_id = ${renewed.contractId},
              released_at = NULL
          WHERE thread_id = 't-p5-scope'
        `;
        yield* sql`
          UPDATE thread_continuity_decisions
          SET outcome = 'pilot_admitted'
          WHERE thread_id = 't-p5-scope'
            AND admitted_run_id = ${admitted.admittedRunId}
        `;
        yield* continuity.handleRunTerminal(
          ThreadId.make("t-p5-scope"),
          admitted.admittedRunId!,
          "completed",
        );
        const afterTerminal = yield* continuity.getSnapshot({
          threadId: ThreadId.make("t-p5-scope"),
        });
        expect(afterTerminal.items[0]?.contract?.status).toBe("paused");
        expect(afterTerminal.items[0]?.lastDecisionOutcome).toBe("pilot_budget_exceeded");
        expect(afterTerminal.activePilotCount).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "counts otherUsage and descendant thread spend and fails closed on subagents/partial/unattributed turns (R1)",
    () => {
      const harness = makeHarness({
        name: "continuity-r1-spend",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 1,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-r1-other");
        yield* seedThreadWithCompletedRun("t-r1-sub");
        yield* seedThreadWithCompletedRun("t-r1-child-root");
        yield* seedThreadWithCompletedRun("t-r1-orphan");
        yield* seedThreadWithCompletedRun("t-r1-unavail-used");
        yield* seedThreadWithCompletedRun("t-r1-no-turn-usage");
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;

        for (const id of [
          "t-r1-other",
          "t-r1-sub",
          "t-r1-child-root",
          "t-r1-orphan",
          "t-r1-unavail-used",
          "t-r1-no-turn-usage",
        ]) {
          yield* continuity.upsertContract({
            threadId: ThreadId.make(id),
            objective: "Obj",
            exitCriteria: "Done",
            nextStep: "Verify",
            allowedAction: "verify_only",
            maxCostUsd: 1,
          });
        }

        // otherUsage (~$90) must trip the $1 cap.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-r1-other-2', 't-r1-other', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-r1-other-2', 't-r1-other', 'run-r1-other-2', 1, 'n1', 'codex', 'pth-r1-other', 'pt-r1-other-2', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-other-2', 't-r1-other', 'pth-r1-other', 'n1', 'att-r1-other-2', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens: 100,
                outputTokens: 50,
                hasSubagents: true,
                otherUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
              },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-r1-other-2', 't-r1-other', 'run-r1-other-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-other") })).items[0]
            ?.primaryReason,
        ).toBe("budget_or_time_exhausted");

        // hasSubagents without otherUsage fails closed.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-r1-sub-2', 't-r1-sub', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-r1-sub-2', 't-r1-sub', 'run-r1-sub-2', 1, 'n1', 'codex', 'pth-r1-sub', 'pt-r1-sub-2', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-sub-2', 't-r1-sub', 'pth-r1-sub', 'n1', 'att-r1-sub-2', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens: 100,
                outputTokens: 50,
                hasSubagents: true,
              },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-r1-sub-2', 't-r1-sub', 'run-r1-sub-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-sub") })).items[0]
            ?.primaryReason,
        ).toBe("incomplete_state");

        // Descendant subagent thread sharing rootThreadId must count toward parent's cap.
        const childThread = makeThread(ThreadId.make("t-r1-child"), EPOCH, {
          projectId: PROJECT_ID,
          title: "Child",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "approval-required",
          lineage: {
            parentThreadId: ThreadId.make("t-r1-child-root"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("t-r1-child-root"),
          },
        });
        yield* sink.write({
          events: [threadCreatedEvent("event:t-r1-child:thread", childThread, EPOCH)],
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-r1-child-1', 't-r1-child', 1, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-r1-child-1', 't-r1-child', 'run-r1-child-1', 1, 'n1', 'codex', 'pth-r1-child', 'pt-r1-child-1', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-child-1', 't-r1-child', 'pth-r1-child', 'n1', 'att-r1-child-1', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens: 200_000,
                outputTokens: 50_000,
                hasSubagents: false,
              },
            })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-child-root") })).items[0]
            ?.primaryReason,
        ).toBe("budget_or_time_exhausted");

        // Orphan turn with NULL run_attempt_id fails closed.
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-orphan-1', 't-r1-orphan', 'pth-r1-orphan', 'n1', NULL, 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                inputTokens: 10,
                outputTokens: 5,
                hasSubagents: false,
              },
            })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-orphan") })).items[0]
            ?.primaryReason,
        ).toBe("incomplete_state");

        // N3a: Completed turn with usageStatus="unavailable" and only tokenUsage.usedTokens fails closed.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-r1-unavail-2', 't-r1-unavail-used', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-r1-unavail-2', 't-r1-unavail-used', 'run-r1-unavail-2', 1, 'n1', 'codex', 'pth-r1-unavail', 'pt-r1-unavail-2', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-unavail-2', 't-r1-unavail-used', 'pth-r1-unavail', 'n1', 'att-r1-unavail-2', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              turnTokenUsage: { usageStatus: "unavailable", hasSubagents: false },
              tokenUsage: { usedTokens: 500 },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-r1-unavail-2', 't-r1-unavail-used', 'run-r1-unavail-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-unavail-used") })).items[0]
            ?.primaryReason,
        ).toBe("incomplete_state");

        // N3b: Completed turn without turnTokenUsage and only tokenUsage.usedTokens fails closed.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            'run-r1-noturn-2', 't-r1-no-turn-usage', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'att-r1-noturn-2', 't-r1-no-turn-usage', 'run-r1-noturn-2', 1, 'n1', 'codex', 'pth-r1-noturn', 'pt-r1-noturn-2', 'completed', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pt-r1-noturn-2', 't-r1-no-turn-usage', 'pth-r1-noturn', 'n1', 'att-r1-noturn-2', 1, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z',
            ${JSON.stringify({
              model: "gpt-5",
              tokenUsage: { usedTokens: 500 },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-r1-noturn-2', 't-r1-no-turn-usage', 'run-r1-noturn-2', NULL, 'assistant', 0, '2099-01-01T00:00:06.000Z', '2099-01-01T00:00:06.000Z',
            ${JSON.stringify({ text: "Finished run 2." })}
          )
        `;
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r1-no-turn-usage") }))
            .items[0]?.primaryReason,
        ).toBe("incomplete_state");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "fails closed on unreadable Git status (R3), shares completion check with sweep (R5), recovers unbound runId (R6), scopes assistant message to latestRunId (R7), and escalates to forceStopThread (R9)",
    () => {
      const harness = makeHarness({
        name: "continuity-r3-r5-r6-r7-r9",
        config: {
          ...DEFAULT_THREAD_CONTINUITY_CONFIG,
          mode: "pilot",
          maxCostUsdPerObjective: 4,
        },
      });
      return Effect.gen(function* () {
        yield* seedThreadWithCompletedRun("t-r3");
        yield* seedThreadWithCompletedRun("t-r5");
        yield* seedThreadWithCompletedRun("t-r6");
        yield* seedThreadWithCompletedRun("t-r7");
        yield* seedThreadWithCompletedRun("t-r9");
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const continuity = yield* ThreadContinuityService.ThreadContinuityService;

        // R3: unreadable Git status rejects upsertContract and fails handleRunTerminal closed.
        harness.workingTree.unreadable = true;
        const noBaseline = yield* continuity
          .upsertContract({
            threadId: ThreadId.make("t-r3"),
            objective: "Obj",
            exitCriteria: "Done",
            nextStep: "Verify",
            allowedAction: "verify_only",
          })
          .pipe(Effect.result);
        expect(noBaseline._tag).toBe("Failure");
        harness.workingTree.unreadable = false;

        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-r3"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        const admittedR3 = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-r3"),
          expectedRunId: RunId.make("run-t-r3-1"),
          dryRun: false,
        });
        expect(admittedR3.accepted).toBe(true);
        harness.workingTree.unreadable = true;
        yield* continuity.handleRunTerminal(
          ThreadId.make("t-r3"),
          admittedR3.admittedRunId!,
          "completed",
        );
        const snapR3 = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r3") });
        expect(snapR3.items[0]?.contract?.status).toBe("paused");
        expect(snapR3.items[0]?.lastDecisionOutcome).toBe("pilot_budget_exceeded");
        harness.workingTree.unreadable = false;

        // R5: enforceActiveTimeouts seeing a completed run before handleRunTerminal still checks scope.
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-r5"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        const admittedR5 = yield* continuity.admitOnce({
          threadId: ThreadId.make("t-r5"),
          expectedRunId: RunId.make("run-t-r5-1"),
          dryRun: false,
        });
        expect(admittedR5.accepted).toBe(true);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
          ) VALUES (
            ${admittedR5.admittedRunId}, 't-r5', 2, 'codex', NULL, 'completed', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:05.000Z', '{}'
          )
        `;
        harness.workingTree.files = [{ path: "sneaky.ts", insertions: 1, deletions: 0 }];
        yield* continuity.enforceActiveTimeouts();
        const snapR5 = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r5") });
        expect(snapR5.items[0]?.contract?.status).toBe("paused");
        expect(snapR5.items[0]?.lastDecisionOutcome).toBe("pilot_budget_exceeded");
        harness.workingTree.files = [];

        // R6: recover admitted_run_id from decision row when lease binding was missed.
        const contractR6 = yield* continuity.upsertContract({
          threadId: ThreadId.make("t-r6"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const acquiredAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 120_000));
        const expiredAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000));
        yield* sql`
          INSERT INTO thread_continuity_workspace_leases (
            canonical_root, thread_id, contract_id, generation, admitted_run_id, acquired_at, expires_at, released_at
          ) VALUES (
            '/work/t-r6', 't-r6', ${contractR6.contractId}, 1, NULL, ${acquiredAt}, ${expiredAt}, NULL
          )
        `;
        yield* sql`
          INSERT INTO thread_continuity_episodes (
            episode_id, thread_id, root_thread_id, contract_id, contract_revision, first_observed_run_id,
            primary_cause, owner_kind, next_action_kind, mechanical_interventions, stalled_seconds, opened_at
          ) VALUES (
            'ep-r6', 't-r6', 't-r6', ${contractR6.contractId}, 1, 'run-t-r6-1',
            'premature_return', 'continuity_pilot', 'verify_only', 0, 0, ${acquiredAt}
          )
        `;
        yield* sql`
          INSERT INTO thread_continuity_decisions (
            decision_id, episode_id, thread_id, contract_id, contract_revision, observed_run_id, causal_key,
            policy_version, mode, destination, primary_cause, primary_reason, secondary_reasons_json,
            owner_kind, outcome, admitted_run_id, attempt_number, explanation, created_at, updated_at
          ) VALUES (
            'dec-r6', 'ep-r6', 't-r6', ${contractR6.contractId}, 1, 'run-t-r6-1', 'ck-r6',
            'v1', 'pilot', 'can_resume', 'premature_return', 'eligible_for_resume', '[]',
            'continuity_pilot', 'pilot_admitted', 'run-recovered-r6', 1, 'admitted', ${acquiredAt}, ${acquiredAt}
          )
        `;
        yield* continuity.enforceActiveTimeouts();
        expect(harness.interrupted.some((call) => call.runId === "run-recovered-r6")).toBe(true);
        // Clean up R6 lease so R9 sees only its own slot.
        yield* continuity.handleRunTerminal(
          ThreadId.make("t-r6"),
          RunId.make("run-recovered-r6"),
          "interrupted",
        );

        // R7: latest run without its own assistant message fails closed even if an older run had one.
        const secondRunR7 = makeRun(ThreadId.make("t-r7"), RunId.make("run-t-r7-2"), EPOCH, {
          providerInstanceId: ProviderInstanceId.make("codex"),
          ordinal: 2,
          status: "completed",
          completedAt: EPOCH,
        });
        yield* sink.write({
          events: [runEvent("event:t-r7:run-2", "run.created", secondRunR7, EPOCH)],
        });
        yield* continuity.upsertContract({
          threadId: ThreadId.make("t-r7"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        const snapR7 = yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r7") });
        expect(snapR7.items[0]?.destination).toBe("waiting");
        expect(snapR7.items[0]?.primaryReason).toBe("incomplete_state");

        // R9: after 5 interrupt sweeps on a stuck run, sweep 6 escalates once to forceStopThread.
        const contractR9 = yield* continuity.upsertContract({
          threadId: ThreadId.make("t-r9"),
          objective: "Obj",
          exitCriteria: "Done",
          nextStep: "Verify",
          allowedAction: "verify_only",
        });
        yield* sql`
          INSERT INTO thread_continuity_workspace_leases (
            canonical_root, thread_id, contract_id, generation, admitted_run_id, acquired_at, expires_at, released_at
          ) VALUES (
            '/work/t-r9', 't-r9', ${contractR9.contractId}, 1, 'run-stuck-r9', ${acquiredAt}, ${expiredAt}, NULL
          )
        `;
        for (let sweep = 0; sweep < 7; sweep += 1) {
          yield* continuity.enforceActiveTimeouts();
        }
        expect(harness.interrupted.filter((call) => call.runId === "run-stuck-r9")).toHaveLength(5);
        expect(harness.forceStopped).toHaveLength(1);
        expect(harness.forceStopped[0]?.runId).toBe("run-stuck-r9");
        expect(
          (yield* continuity.getSnapshot({ threadId: ThreadId.make("t-r9") })).items[0]?.contract
            ?.status,
        ).toBe("paused");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "detects real-Git R4 escapes: committed diff, gitignored .env, info/exclude, assume-unchanged, untracked dir, escaping symlink, and >256 dirty files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-r4-" });
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-r4-out-" });
        const git = (args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync("git", [...args], {
            cwd: dir,
            encoding: "utf8",
          });

        git(["init"]);
        git(["config", "user.email", "test@example.com"]);
        git(["config", "user.name", "Test"]);
        NodeFS.mkdirSync(NodePath.join(dir, "src"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), ".env\n");
        NodeFS.writeFileSync(NodePath.join(dir, "src", "search.ts"), "export const a = 1;\n");
        NodeFS.writeFileSync(NodePath.join(dir, "tracked.txt"), "clean\n");
        NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "outside\n");
        git(["add", ".gitignore", "src/search.ts", "tracked.txt"]);
        git(["commit", "-m", "init"]);

        const isolation = yield* WorkspaceIsolation.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              NodeFileSystem.layer,
              Layer.succeed(GitWorkflowService.GitWorkflowService, {
                repositoryRoot: (cwd: string) => Effect.succeed(cwd),
                headPath: (cwd: string) => Effect.succeed(`${cwd}/.git/worktrees/wt/HEAD`),
                invalidateLocalStatus: () => Effect.void,
                localStatus: () =>
                  Effect.fail(new TestGitStubError({ detail: "should use real git" })),
              } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
            ),
          ),
        );

        const base = yield* isolation.inspectWorkingTreePaths(dir);
        expect(base).not.toBeNull();
        expect(base?.capped).toBe(false);
        expect(base?.hasEscapingSymlink).toBe(false);
        const baseHeadSha = base!.headSha!;
        const baseDigest = base!.statusDigest!;

        // 1. Gitignored .env changes digest and same-size/same-ms overwrites are detected by content hash.
        const fixedTime = 1_767_225_600;
        NodeFS.writeFileSync(NodePath.join(dir, ".env"), "SECRET=1\n");
        NodeFS.utimesSync(NodePath.join(dir, ".env"), fixedTime, fixedTime);
        const withEnv = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withEnv?.ignoredSnapshot.has(".env")).toBe(true);
        expect(withEnv?.statusDigest).not.toBe(baseDigest);
        NodeFS.writeFileSync(NodePath.join(dir, ".env"), "SECRET=2\n");
        NodeFS.utimesSync(NodePath.join(dir, ".env"), fixedTime, fixedTime);
        const withEnvOverwrite = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withEnvOverwrite?.ignoredSnapshot.get(".env")).not.toBe(
          withEnv?.ignoredSnapshot.get(".env"),
        );
        expect(withEnvOverwrite?.statusDigest).not.toBe(withEnv?.statusDigest);
        NodeFS.unlinkSync(NodePath.join(dir, ".env"));

        // 1b. Nested edit inside a small ignored directory is detected recursively.
        NodeFS.appendFileSync(NodePath.join(dir, ".gitignore"), "ignored_dir/\n");
        git(["add", ".gitignore"]);
        git(["commit", "-m", "ignore dir"]);
        const nestedBaseHead = git(["rev-parse", "HEAD"]).trim();
        NodeFS.mkdirSync(NodePath.join(dir, "ignored_dir", "sub"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "ignored_dir", "sub", "cfg.txt"), "val-a");
        NodeFS.utimesSync(
          NodePath.join(dir, "ignored_dir", "sub", "cfg.txt"),
          fixedTime,
          fixedTime,
        );
        const withIgnoredDir1 = yield* isolation.inspectWorkingTreePaths(dir, {
          baseHeadSha: nestedBaseHead,
        });
        NodeFS.writeFileSync(NodePath.join(dir, "ignored_dir", "sub", "cfg.txt"), "val-b");
        NodeFS.utimesSync(
          NodePath.join(dir, "ignored_dir", "sub", "cfg.txt"),
          fixedTime,
          fixedTime,
        );
        const withIgnoredDir2 = yield* isolation.inspectWorkingTreePaths(dir, {
          baseHeadSha: nestedBaseHead,
        });
        expect(withIgnoredDir2?.ignoredSnapshot.get("ignored_dir/")).not.toBe(
          withIgnoredDir1?.ignoredSnapshot.get("ignored_dir/"),
        );
        NodeFS.rmSync(NodePath.join(dir, "ignored_dir"), { recursive: true, force: true });

        // 2. .git/info/exclude file appears in ignoredSnapshot.
        NodeFS.writeFileSync(NodePath.join(dir, ".git", "info", "exclude"), "hidden.tmp\n");
        NodeFS.writeFileSync(NodePath.join(dir, "hidden.tmp"), "x");
        const withExcluded = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withExcluded?.ignoredSnapshot.has("hidden.tmp")).toBe(true);
        NodeFS.unlinkSync(NodePath.join(dir, "hidden.tmp"));

        // 3. assume-unchanged modification is detected in dirtyPaths & digest.
        git(["update-index", "--assume-unchanged", "tracked.txt"]);
        NodeFS.writeFileSync(NodePath.join(dir, "tracked.txt"), "tampered\n");
        const withAssume = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withAssume?.dirtyPaths).toContain("tracked.txt");
        expect(withAssume?.statusDigest).not.toBe(baseDigest);
        NodeFS.writeFileSync(NodePath.join(dir, "tracked.txt"), "clean\n");
        git(["update-index", "--no-assume-unchanged", "tracked.txt"]);

        // 3b. Uppercase skip-worktree ('S') modification is detected in dirtyPaths & digest.
        git(["update-index", "--skip-worktree", "tracked.txt"]);
        NodeFS.writeFileSync(NodePath.join(dir, "tracked.txt"), "tampered-skip\n");
        const withSkip = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withSkip?.dirtyPaths).toContain("tracked.txt");
        expect(withSkip?.statusDigest).not.toBe(baseDigest);

        // 3c. So is swapping the flagged file for a symlink to identical bytes outside, even when
        // the target looks internal until `src/jump` (the repo root) is followed before `..`.
        NodeFS.writeFileSync(NodePath.join(outsideDir, "same-bytes.txt"), "clean\n");
        NodeFS.symlinkSync("..", NodePath.join(dir, "src", "jump"));
        NodeFS.unlinkSync(NodePath.join(dir, "tracked.txt"));
        NodeFS.symlinkSync(
          `src/jump/../${NodePath.relative(NodePath.dirname(dir), outsideDir)}/same-bytes.txt`,
          NodePath.join(dir, "tracked.txt"),
        );
        expect(NodeFS.readFileSync(NodePath.join(dir, "tracked.txt"), "utf8")).toBe("clean\n");
        const withSwap = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withSwap?.dirtyPaths).toContain("tracked.txt");
        expect(withSwap?.hasEscapingSymlink).toBe(true);
        NodeFS.unlinkSync(NodePath.join(dir, "src", "jump"));
        NodeFS.unlinkSync(NodePath.join(dir, "tracked.txt"));
        NodeFS.writeFileSync(NodePath.join(dir, "tracked.txt"), "clean\n");
        git(["update-index", "--no-skip-worktree", "tracked.txt"]);

        // 4. File inside an untracked directory appears explicitly (-uall).
        NodeFS.mkdirSync(NodePath.join(dir, "untracked_dir"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "untracked_dir", "nested.ts"), "bad");
        const withUntrackedDir = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withUntrackedDir?.dirtyPaths).toContain("untracked_dir/nested.ts");
        NodeFS.rmSync(NodePath.join(dir, "untracked_dir"), { recursive: true, force: true });

        // 5. Escaping symlink inside src/ is flagged.
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "secret.txt"),
          NodePath.join(dir, "src", "escape-link"),
        );
        const withEscape = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withEscape?.hasEscapingSymlink).toBe(true);
        NodeFS.unlinkSync(NodePath.join(dir, "src", "escape-link"));

        // 6. Committed out-of-scope edit shows up via baseHeadSha..HEAD diff.
        NodeFS.writeFileSync(NodePath.join(dir, "committed-outside.ts"), "bad");
        git(["add", "committed-outside.ts"]);
        git(["commit", "-m", "sneak"]);
        const withCommitted = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(withCommitted?.dirtyPaths).toContain("committed-outside.ts");

        // 6a. Committed rename from outside allowedPaths into allowedPaths reports both paths.
        const renameBaseHead = git(["rev-parse", "HEAD"]).trim();
        git(["mv", "tracked.txt", "src/tracked-renamed.txt"]);
        git(["commit", "-m", "rename outside file into src"]);
        const withRename = yield* isolation.inspectWorkingTreePaths(dir, {
          baseHeadSha: renameBaseHead,
        });
        expect(withRename?.dirtyPaths).toContain("tracked.txt");
        expect(withRename?.dirtyPaths).toContain("src/tracked-renamed.txt");
        git(["reset", "--hard", "HEAD~1"]);

        // 6b. Pre-existing committed escaping symlink (mode 120000) is flagged even when clean.
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "secret.txt"),
          NodePath.join(dir, "committed-escape"),
        );
        git(["add", "committed-escape"]);
        git(["commit", "-m", "add escaping symlink"]);
        const committedSymlinkHead = git(["rev-parse", "HEAD"]).trim();
        const withCommittedSymlink = yield* isolation.inspectWorkingTreePaths(dir, {
          baseHeadSha: committedSymlinkHead,
        });
        expect(withCommittedSymlink?.hasEscapingSymlink).toBe(true);
        git(["reset", "--hard", "HEAD~1"]);

        // 7. > 256 dirty files triggers capped fail-closed state.
        for (let i = 0; i < 260; i += 1) {
          NodeFS.writeFileSync(NodePath.join(dir, `f-${i}.txt`), "x");
        }
        const capped = yield* isolation.inspectWorkingTreePaths(dir, { baseHeadSha });
        expect(capped?.capped).toBe(true);
        expect(capped?.statusDigest).toBeNull();
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer))),
  );

  it.effect.each([
    { change: "deletes a gitignored file", ignored: ".env", restarted: false },
    { change: "edits a gitignored folder before a restart", ignored: "cache", restarted: true },
  ])("pauses contract when a pilot run $change outside allowedPaths", ({ ignored, restarted }) => {
    const harness = makeHarness({
      name: `continuity-r4-ignored-${restarted}`,
      config: {
        ...DEFAULT_THREAD_CONTINUITY_CONFIG,
        mode: "pilot",
        maxCostUsdPerObjective: 10,
        allowIsolatedWorktreeEdits: true,
      },
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-r4-ignored-" });
      const dir = NodePath.join(root, "api");
      NodeFS.mkdirSync(dir);
      const git = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", [...args], {
          cwd: dir,
          encoding: "utf8",
        });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      NodeFS.mkdirSync(NodePath.join(dir, "src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), `${ignored}\n`);
      NodeFS.writeFileSync(NodePath.join(dir, "src", "ok.ts"), "export const x = 1;\n");
      git(["add", ".gitignore", "src/ok.ts"]);
      git(["commit", "-m", "init"]);
      const ignoredPath = NodePath.join(dir, ignored);
      if (restarted) {
        NodeFS.mkdirSync(ignoredPath);
        NodeFS.writeFileSync(NodePath.join(ignoredPath, "state.json"), "1");
      } else {
        NodeFS.writeFileSync(ignoredPath, "SECRET=1\n");
      }

      const threadId = ThreadId.make("t-r4-ignored");
      yield* seedThreadWithCompletedRun(threadId, {
        runtimeMode: "auto-accept-edits",
        worktreePath: dir,
      });
      const continuity = yield* ThreadContinuityService.ThreadContinuityService;
      yield* continuity.upsertContract({
        threadId,
        objective: "Edit src",
        exitCriteria: "Done",
        nextStep: "Update src/ok.ts",
        allowedAction: "edit_and_verify",
        allowedPaths: ["src"],
      });
      const admit = continuity.admitOnce({
        threadId,
        expectedRunId: RunId.make(`run-${threadId}-1`),
        dryRun: false,
      });
      // The Codex sandbox may also write to a task folder's sibling worktrees, which have no lease.
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      yield* taskFolders.put({
        root,
        projectId: PROJECT_ID,
        projectRoot: "/work/main",
        anchor: "/work",
        projectPath: dir,
        projectIsWorktree: true,
        repositories: [
          { repositoryPath: "/work/web", worktreePath: NodePath.join(root, "web"), name: "web" },
        ],
      });
      expect(yield* admit).toMatchObject({
        accepted: false,
        reason: "shared_or_unisolated_checkout",
      });
      yield* taskFolders.remove(root);
      const admitted = yield* admit;
      expect(admitted.accepted).toBe(true);

      if (restarted) NodeFS.writeFileSync(NodePath.join(ignoredPath, "state.json"), "2");
      else NodeFS.unlinkSync(ignoredPath);
      const current = restarted
        ? yield* ThreadContinuityService.ThreadContinuityService.pipe(
            Effect.provide(Layer.fresh(ThreadContinuityService.layer)),
          )
        : continuity;
      const finish = current.handleRunTerminal(threadId, admitted.admittedRunId!, "completed");

      // An unreadable contract must keep the lease, so the next sweep checks the scope again.
      yield* sql`ALTER TABLE thread_continuity_contracts RENAME TO unreadable_contracts`;
      expect((yield* Effect.exit(finish))._tag).toBe("Failure");
      yield* sql`ALTER TABLE unreadable_contracts RENAME TO thread_continuity_contracts`;

      yield* finish;
      const snap = yield* continuity.getSnapshot({ threadId });
      expect(snap.items[0]?.contract?.status).toBe("paused");
      expect(snap.items[0]?.lastDecisionOutcome).toBe("pilot_budget_exceeded");
    }).pipe(Effect.provide(harness.layer));
  });
});
