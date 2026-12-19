import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_THREAD_CONTINUITY_CONFIG,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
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
        interruptThread: () => Effect.succeed({ type: "no_active_run" } as const),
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
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          fileCount: 0,
          filesDigest: "clean-digest" as never,
          insertions: 0,
          deletions: 0,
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
    layer: ThreadContinuityService.layer.pipe(Layer.provideMerge(serviceDeps)),
  };
}

function seedThreadWithCompletedRun(id: string) {
  const threadId = ThreadId.make(id);
  const runId = RunId.make(`run-${id}-1`);
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const thread = makeThread(threadId, EPOCH, {
      projectId: PROJECT_ID,
      title: `Thread ${id}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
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

        yield* continuity.handleStopEvent(ThreadId.make("t1"), admitted.admittedRunId);
        const snap = yield* continuity.getSnapshot({ threadId: ThreadId.make("t1") });
        expect(snap.activePilotCount).toBe(0);
        expect(snap.items[0]?.contract?.status).toBe("paused");
        expect(snap.items[0]?.contract?.revocationGeneration).toBe(1);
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
    "hashes symlinks without following them and detects same-length regular file edits safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuity-m1-" });
        const regularPath = path.join(dir, "sample.txt");
        const symlinkPath = path.join(dir, "zero-link");
        yield* fs.writeFileString(regularPath, "alpha");
        yield* fs.symlink("/dev/zero", symlinkPath);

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
                      files: [
                        { path: "sample.txt", insertions: 1, deletions: 0 },
                        { path: "zero-link", insertions: 0, deletions: 0 },
                      ],
                      fileCount: 2,
                      filesDigest: "ignored-when-root-present" as never,
                      insertions: 1,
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
});
