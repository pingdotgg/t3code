// oxlint-disable effecttsgo/node-builtin-import -- mkfifo creates a real POSIX FIFO for the M1-R regression test
import * as NodeChildProcess from "node:child_process";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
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
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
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

function makeHarness(options: { readonly name: string; readonly config?: ThreadContinuityConfig }) {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const interrupted: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];
  const workingTree = {
    files: [] as Array<{
      readonly path: string;
      readonly insertions: number;
      readonly deletions: number;
    }>,
    filesDigest: "clean-digest",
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
      }),
    ),
  ).pipe(Layer.provide(baseRuntime));

  const stubGit = Layer.succeed(GitWorkflowService.GitWorkflowService, {
    repositoryRoot: (cwd: string) => Effect.succeed(cwd),
    headPath: (cwd: string) => Effect.succeed(`${cwd}/.git/worktrees/wt/HEAD`),
    localStatus: () =>
      Effect.succeed({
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

  const serviceDeps = Layer.mergeAll(
    baseRuntime,
    databaseLayer,
    ServerSettings.layerTest(settings),
    recordingThreads,
    stubGit,
    stubProjects,
    NodeFileSystem.layer,
  );

  return {
    dispatched,
    interrupted,
    workingTree,
    layer: ThreadContinuityService.layer.pipe(Layer.provideMerge(serviceDeps)),
  };
}

function seedThreadWithCompletedRun(
  id: string,
  options?: {
    readonly runtimeMode?: RuntimeMode;
    readonly omitAssistantMessage?: boolean;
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
      runtimeMode: options?.runtimeMode ?? "auto-accept-edits",
      worktreePath: `/work/${id}` as never,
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
        yield* seedThreadWithCompletedRun("t-p5-scope");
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
});
