import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, type CommandId } from "@t3tools/contracts/baseSchemas";
import {
  BUNNY_CONSTRAINTS_MAX_BYTES,
  BUNNY_CONSTRAINTS_MAX_TOKENS,
} from "@t3tools/contracts/bunny";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { claudeRuntimeQueryPolicyForRuntimePolicy } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as BunnyService from "./BunnyService.ts";
import * as BunnyWorkingStateService from "./BunnyWorkingStateService.ts";

const TEST_PROJECT_ID = ProjectId.make("proj:bunny-test");
const CHIEF_MODEL = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
};
const WORKER_MODEL = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.3-codex",
};

interface DispatchedMessage {
  readonly threadId: ThreadId;
  readonly text: string;
}

interface LaunchedThread {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly initialText?: string | undefined;
  readonly model: string;
}

const makeTestLayer = () => {
  const launched: LaunchedThread[] = [];
  const dispatched: DispatchedMessage[] = [];
  let seq = 0;

  const mockThreadLaunch = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: (input: {
      readonly title: string;
      readonly modelSelection: { readonly model: string };
      readonly initialMessage?: { readonly text: string } | undefined;
    }) => {
      seq += 1;
      const threadId = ThreadId.make(`thread:bunny-test-${seq}`);
      launched.push({
        threadId,
        title: input.title,
        initialText: input.initialMessage?.text,
        model: input.modelSelection.model,
      });
      return Effect.succeed({
        threadId,
        projection: {
          thread: {
            id: threadId,
            worktreePath: null,
            branch: null,
          },
        },
      });
    },
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const mockOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    dispatch: (command: {
      readonly type: string;
      readonly commandId: CommandId;
      readonly threadId?: ThreadId;
      readonly text?: string;
    }) => {
      if (command.type === "message.dispatch" && command.threadId && command.text !== undefined) {
        dispatched.push({ threadId: command.threadId, text: command.text });
      }
      return Effect.void;
    },
  } as unknown as Orchestrator.OrchestratorV2["Service"]);

  const mockProjects = Layer.succeed(ProjectStore.ProjectStoreV2, {
    get: (id: ProjectId) =>
      Effect.succeed(
        id === TEST_PROJECT_ID
          ? Option.some({
              id: TEST_PROJECT_ID,
              workspaceRoot: "/tmp/bunny-nonexistent-repo",
              defaultModelSelection: WORKER_MODEL,
            })
          : Option.none(),
      ),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const mockProjections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    getThreadRecords: () => Effect.succeed({ runs: [], messages: [], turnItems: [] }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  let seqUuid = 0;
  const testCrypto = Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => {
      const bytes = new Uint8Array(size);
      seqUuid += 1;
      let remaining = seqUuid;
      for (let i = 0; i < size && remaining > 0; i += 1) {
        bytes[i] = remaining & 0xff;
        remaining = Math.floor(remaining / 256);
      }
      return bytes;
    }),
  );

  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const workingStateLayer = BunnyWorkingStateService.layer.pipe(
    Layer.provide(sqlLayer),
    Layer.provide(testCrypto),
  );
  const bunnyLayer = BunnyService.layer.pipe(
    Layer.provideMerge(workingStateLayer),
    Layer.provideMerge(sqlLayer),
    Layer.provideMerge(testCrypto),
    Layer.provide(mockThreadLaunch),
    Layer.provide(mockOrchestrator),
    Layer.provide(mockProjects),
    Layer.provide(mockProjections),
  );

  return { layer: bunnyLayer, launched, dispatched };
};

describe("BunnyWorkingStateService", () => {
  it.effect(
    "handles supersession, expiry, priority ordering, and hard <= 500 token budget cap",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        yield* runMigrations();
        const workingState = yield* BunnyWorkingStateService.BunnyWorkingStateService;

        const space = yield* (yield* BunnyService.BunnyService).upsertSpace({
          name: "Payments",
        });

        const oldConstraint = yield* workingState.upsert({
          kind: "constraint",
          spaceId: null,
          content: "Use Postgres 15 only",
        });
        const newConstraint = yield* workingState.upsert({
          kind: "constraint",
          spaceId: null,
          content: "Use Postgres 16 only",
          supersedesId: oldConstraint.id,
        });
        const correction = yield* workingState.upsert({
          kind: "correction",
          spaceId: null,
          content: "Never modify unrelated docs",
        });
        yield* workingState.upsert({
          kind: "constraint",
          spaceId: space.id,
          content: "Keep Stripe webhook idempotent",
        });
        yield* workingState.upsert({
          kind: "open_question",
          spaceId: null,
          content: "Should retries use jitter?",
        });
        yield* workingState.upsert({
          kind: "constraint",
          spaceId: null,
          content: "Expired rule that must be hidden",
          expiresAt: "2020-01-01T00:00:00.000Z",
        });

        const entries = yield* workingState.list();
        const superseded = entries.find((entry) => entry.id === oldConstraint.id);
        assert.strictEqual(superseded?.status, "superseded");
        assert.strictEqual(superseded?.supersededBy, newConstraint.id);

        const rendered = yield* workingState.renderForInjection({
          spaceId: space.id,
          nowIso: "2027-01-01T00:00:00.000Z",
        });
        assert.isTrue(rendered.text.includes(correction.content));
        assert.isFalse(rendered.text.includes("Use Postgres 15 only"));
        assert.isFalse(rendered.text.includes("Expired rule"));
        assert.isBelow(
          rendered.text.indexOf("CORRECTION"),
          rendered.text.indexOf("Use Postgres 16 only"),
        );
        assert.isBelow(
          rendered.text.indexOf("Use Postgres 16 only"),
          rendered.text.indexOf("Keep Stripe webhook idempotent"),
        );
        assert.isBelow(
          rendered.text.indexOf("Keep Stripe webhook idempotent"),
          rendered.text.indexOf("OPEN_QUESTION"),
        );

        for (let i = 0; i < 12; i += 1) {
          yield* workingState.upsert({
            kind: "constraint",
            spaceId: null,
            content: `Long invariant #${i}: ${"x".repeat(220)}`,
          });
        }
        const capped = yield* workingState.renderForInjection({
          spaceId: space.id,
          nowIso: "2027-01-01T00:00:00.000Z",
        });
        assert.isAbove(capped.omittedCount, 0);
        assert.isAtMost(Buffer.byteLength(capped.text, "utf8"), BUNNY_CONSTRAINTS_MAX_BYTES);
        assert.isAtMost(capped.tokenEstimate, BUNNY_CONSTRAINTS_MAX_TOKENS);
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("BunnyService runtime invariants", () => {
  it.effect(
    "splices verbatim prompt + constraints, enforces asymmetric routing, queues concurrency, throttles inbox, and claims to /library",
    () => {
      const { layer, launched, dispatched } = makeTestLayer();
      return Effect.gen(function* () {
        yield* runMigrations();
        const bunny = yield* BunnyService.BunnyService;

        const initialized = yield* bunny.initialize({
          projectId: TEST_PROJECT_ID,
          chiefModel: CHIEF_MODEL,
          workerModel: WORKER_MODEL,
          enforceAsymmetricRouting: true,
          maxConcurrentWorkers: 1,
        });
        assert.isTrue(initialized.initialized);
        const mainThreadId = initialized.mainThreadId!;
        assert.strictEqual(yield* bunny.roleOfThread(mainThreadId), "chief");

        const verbatim = "Refactor auth middleware, keep error codes exact, zero downtime.";
        yield* bunny.recordUserVerbatim(mainThreadId, verbatim);
        yield* bunny.upsertWorkingState({
          kind: "constraint",
          spaceId: null,
          content: "Do not change public HTTP status codes",
        });

        const denied = yield* bunny
          .createTask({
            title: "Unauthorized flagship task",
            goal: "Should be blocked",
            modelOverride: CHIEF_MODEL,
            allowModelEscalation: false,
          })
          .pipe(Effect.result);
        assert.strictEqual(denied._tag, "Failure");
        if (denied._tag === "Failure") {
          assert.strictEqual(denied.failure.code, "capability_denied");
        }

        const task1 = yield* bunny.createTask({
          title: "Refactor middleware",
          goal: "Clean up token parser",
          acceptanceCriteria: "All auth tests pass",
        });
        assert.strictEqual(task1.status, "running");
        assert.strictEqual(yield* bunny.roleOfThread(task1.workerThreadId), "worker");
        const firstLaunch = launched.find((entry) => entry.threadId === task1.workerThreadId);
        assert.isDefined(firstLaunch?.initialText);
        assert.include(firstLaunch!.initialText!, `<user_verbatim>\n${verbatim}\n</user_verbatim>`);
        assert.include(firstLaunch!.initialText!, "Do not change public HTTP status codes");

        const task2 = yield* bunny.createTask({
          title: "Escalated architecture review",
          goal: "Verify migration safety",
          modelOverride: CHIEF_MODEL,
          allowModelEscalation: true,
        });
        assert.strictEqual(task2.status, "queued");
        assert.strictEqual(
          launched.find((entry) => entry.threadId === task2.workerThreadId)?.model,
          CHIEF_MODEL.model,
        );

        const urgent = yield* bunny.recordInboxItem({
          taskId: task1.id,
          workerThreadId: task1.workerThreadId,
          severity: "urgent_gate",
          summary: "Approve write access",
          detail: "Needs approval",
        });
        const batched = yield* bunny.recordInboxItem({
          taskId: task1.id,
          workerThreadId: task1.workerThreadId,
          severity: "batched_question",
          summary: "Prefer helper name?",
          detail: "Non-blocking question",
        });
        assert.strictEqual(urgent.status, "surfaced");
        assert.strictEqual(batched.status, "pending");
        yield* bunny.resolveInboxItem(urgent.id);

        const claim = yield* bunny.submitClaim({
          taskId: task1.id,
          title: "Auth middleware refactored",
          verificationSummary: "Unit tests green.",
          acceptanceChecklist: [{ item: "Auth tests pass", passed: true }],
          deliverables: [
            {
              title: "middleware.ts",
              kind: "file",
              path: "src/middleware.ts",
              summary: "Refactored token parsing",
            },
          ],
        });
        assert.strictEqual(claim.status, "pending");

        const reworked = yield* bunny.decideClaim({
          claimId: claim.id,
          action: "rework",
          feedback: "Handle empty bearer header",
        });
        assert.strictEqual(reworked.status, "rework_requested");
        assert.isTrue(
          dispatched.some(
            (message) =>
              message.threadId === task1.workerThreadId &&
              message.text.includes("Handle empty bearer header"),
          ),
        );

        const claimed = yield* bunny.decideClaim({
          claimId: claim.id,
          action: "claim",
        });
        assert.strictEqual(claimed.status, "claimed");

        const snapshot = yield* bunny.getSnapshot();
        assert.strictEqual(snapshot.tasks.find((task) => task.id === task1.id)?.status, "claimed");
        assert.isAbove(snapshot.deliverables.length, 0);
        assert.strictEqual(snapshot.deliverables[0]?.path, "src/middleware.ts");

        const promoted = yield* bunny.drainQueuedTasks();
        assert.strictEqual(promoted, 1);
        const afterDrain = yield* bunny.getSnapshot();
        assert.strictEqual(
          afterDrain.tasks.find((task) => task.id === task2.id)?.status,
          "running",
        );
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("Bunny tool stripping and Depth-1 cap", () => {
  it("strips built-in Claude execution tools when coordinatorOnly is true", () => {
    const policy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: null,
      coordinatorOnly: true,
    });
    assert.deepStrictEqual(policy, {
      permissionMode: "default",
      tools: [],
      installPermissionCallback: true,
    });
  });

  it.effect("restricts bunnyChiefOnly and hiddenFromSubagents by Bunny thread role", () =>
    Effect.gen(function* () {
      const baseScope = {
        environmentId: EnvironmentId.make("env:bunny-test"),
        requestNamespace: "test",
        issuedAt: 0,
        thread: undefined,
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>(),
      };

      const chiefAllowed = yield* Effect.sync(
        () => McpInvocationContext.bunnyChiefOnly() && McpInvocationContext.hiddenFromSubagents(),
      ).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          bunnyRole: "chief",
        }),
      );
      assert.isTrue(chiefAllowed);

      const workerCheck = yield* Effect.sync(() => ({
        chiefOnly: McpInvocationContext.bunnyChiefOnly(),
        canDelegate: McpInvocationContext.hiddenFromSubagents(),
      })).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          bunnyRole: "worker",
        }),
      );
      assert.deepStrictEqual(workerCheck, { chiefOnly: false, canDelegate: false });

      const normalAllowed = yield* Effect.sync(() => ({
        chiefOnly: McpInvocationContext.bunnyChiefOnly(),
        canDelegate: McpInvocationContext.hiddenFromSubagents(),
      })).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, baseScope));
      assert.deepStrictEqual(normalAllowed, { chiefOnly: false, canDelegate: true });
    }),
  );
});
