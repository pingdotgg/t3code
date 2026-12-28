import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Checkpoint Rollback & Conversation Rewind", () => {
  const story = Story.make({ name: "checkpoint-rollback" });

  it.effect(
    "rolls back later completed runs, retires their plans and task lists, and keeps earlier plans active",
    () => {
      const t1 = Thread.ref("rollback-plans");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-kept-tasks",
            kind: "todo_list",
            steps: [{ id: "step-1", text: "Kept step", status: "completed" }],
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "Turn 1 done")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-tasks",
            kind: "todo_list",
            steps: [{ id: "step-2", text: "Discarded step", status: "running" }],
          }),
        ),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-proposed",
            kind: "proposed_plan",
            markdown: "# Discarded plan",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        // Roll back to after turn 1 (ordinal 1) without touching workspace files.
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        Story.succeed(Provider.rollbackThread),

        Story.runs(t1, ["completed", "rolled_back"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, string>(p.plans.map((plan) => [plan.id, plan.status]));
          assert.equal(byId.get("plan-kept-tasks"), "active");
          assert.equal(byId.get("plan-discarded-tasks"), "superseded");
          assert.equal(byId.get("plan-discarded-proposed"), "superseded");
        }),
      );
    },
  );

  it.effect("brings back the task list that a rolled back turn replaced", () => {
    const t1 = Thread.ref("rollback-restores-tasks");
    const statuses = (expected: Record<string, string>) =>
      Story.projection(t1, (p) => {
        assert.deepStrictEqual(
          Object.fromEntries(p.plans.map((plan) => [plan.id, plan.status])),
          expected,
        );
      });
    // A story fails on a provider call it never answered, so `null` also proves none was made.
    const rollbackTo = (ordinal: number, taskListId: string | null) => [
      Story.when(Thread.rollback(t1, ordinal, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),
      ...(taskListId === null
        ? []
        : [
            Story.call(Provider.restoreTaskList, { threadId: t1, taskListId }),
            Story.succeed(Provider.restoreTaskList),
          ]),
    ];
    const first = { id: "step-1", text: "First", status: "pending" } as const;
    const firstDone = { ...first, status: "completed" } as const;
    return story(
      Story.runningTurn(t1, "turn 1"),
      Story.emit(Provider.plan(t1, { id: "tasks-1", kind: "todo_list", steps: [first] })),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.send(t1, "turn 2")),
      Story.turnStarts(t1, "turn 2"),
      Story.emit(
        Provider.plan(t1, {
          id: "tasks-2",
          kind: "todo_list",
          replaces: { id: "tasks-1", steps: [first] },
          steps: [firstDone],
        }),
      ),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.send(t1, "turn 3")),
      Story.turnStarts(t1, "turn 3"),
      Story.emit(
        Provider.plan(t1, {
          id: "tasks-3",
          kind: "todo_list",
          replaces: { id: "tasks-2", steps: [firstDone] },
          steps: [{ id: "step-2", text: "Second", status: "pending" }],
        }),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      statuses({ "tasks-1": "superseded", "tasks-2": "superseded", "tasks-3": "active" }),

      ...rollbackTo(2, "tasks-2"),
      // Turn 2's list is current again; turn 1's stays replaced by the kept turn 2.
      statuses({ "tasks-1": "superseded", "tasks-2": "completed", "tasks-3": "superseded" }),

      ...rollbackTo(1, "tasks-1"),
      statuses({ "tasks-1": "active", "tasks-2": "superseded", "tasks-3": "superseded" }),

      // Claude's session still remembers the discarded list and retires it again.
      Story.when(Thread.send(t1, "turn 4")),
      Story.turnStarts(t1, "turn 4"),
      Story.emit(
        Provider.plan(t1, {
          id: "tasks-4",
          kind: "todo_list",
          replaces: { id: "tasks-3", steps: [] },
          steps: [{ id: "step-3", text: "Third", status: "pending" }],
        }),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      ...rollbackTo(1, null),
      statuses({
        "tasks-1": "active",
        "tasks-2": "superseded",
        "tasks-3": "superseded",
        "tasks-4": "superseded",
      }),
    );
  });

  it.effect(
    "never hands the provider an older task list than the newest one a kept turn wrote",
    () => {
      const t1 = Thread.ref("rollback-keeps-newer-tasks");
      const step = { id: "step-1", text: "First", status: "pending" } as const;
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(Provider.plan(t1, { id: "tasks-1", kind: "todo_list", steps: [step] })),
        Story.emit(Provider.turnCompleted(t1)),

        // No discarded run retired this list, so nothing says which list Claude still holds.
        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(Provider.plan(t1, { id: "tasks-2", kind: "todo_list", steps: [step] })),
        Story.emit(
          Provider.plan(t1, {
            id: "tasks-2",
            kind: "todo_list",
            status: "superseded",
            steps: [step],
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 3")),
        Story.turnStarts(t1, "turn 3"),
        Story.emit(Provider.plan(t1, { id: "tasks-3", kind: "todo_list", steps: [step] })),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        Story.succeed(Provider.rollbackThread),
        Story.projection(t1, (p) => {
          assert.deepStrictEqual(
            Object.fromEntries(p.plans.map((plan) => [plan.id, plan.status])),
            { "tasks-1": "active", "tasks-2": "superseded", "tasks-3": "superseded" },
          );
        }),
      );
    },
  );

  it.effect("leaves the provider's task list alone when the rewind does not commit", () => {
    const fails = Story.make({
      name: "rollback-fails-keeps-tasks",
      expectedFailedEffects: ["provider-thread.rollback"],
    });
    const t1 = Thread.ref("rollback-fails-keeps-tasks");
    const step = { id: "step-1", text: "First", status: "pending" } as const;
    return fails(
      Story.runningTurn(t1, "turn 1"),
      Story.emit(Provider.plan(t1, { id: "tasks-1", kind: "todo_list", steps: [step] })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "turn 2")),
      Story.turnStarts(t1, "turn 2"),
      Story.emit(
        Provider.plan(t1, {
          id: "tasks-2",
          kind: "todo_list",
          replaces: { id: "tasks-1", steps: [step] },
          steps: [step],
        }),
      ),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.failWrites("refused"),
      Story.succeed(Provider.rollbackThread),
      Story.failWrites(false),
      Story.runs(t1, ["completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepStrictEqual(Object.fromEntries(p.plans.map((plan) => [plan.id, plan.status])), {
          "tasks-1": "superseded",
          "tasks-2": "active",
        });
      }),
    );
  });

  it.effect("shows, protects and stops background work that a rewind kept running", () => {
    const keeps = Story.make({
      name: "rollback-kept-work",
      providers: { codex: { driver: "codex", rollbackKeepsBackgroundWork: true } },
    });
    const t1 = Thread.ref("rollback-kept-work");
    return keeps(
      Story.runningTurn(t1, "start a review in the background"),
      Story.emit(Provider.backgroundTasks(t1, [{ taskId: "review", kind: "subagent" }])),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "discarded")),
      Story.turnStarts(t1, "discarded"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["completed", "rolled_back"]),
      Story.shell(t1, (shell) => {
        assert.deepEqual(
          shell.pendingBackgroundTasks?.map((task) => task.taskId),
          ["review"],
        );
      }),

      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /is still running background agents/),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["completed", "rolled_back"]),

      Story.when(Thread.send(t1, "next")),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.isUndefined(p.providerThreads[0]?.rollbackKeptBackgroundWork);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("forgets context usage measured before a rewind to the thread start", () => {
    const t1 = Thread.ref("rollback-context-usage");
    return story(
      Story.runningTurn(t1, "measure context"),
      Story.emit(Provider.contextUsage(t1, { usedTokens: 42_000, maxTokens: 200_000 })),
      Story.emit(Provider.turnCompleted(t1)),

      Story.projection(t1, (p) => {
        assert.equal(p.providerThreads[0]?.contextUsage?.usedTokens, 42_000);
      }),

      // Rewind to ordinal 0 (thread start) clears measured context usage.
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),

      Story.runs(t1, ["rolled_back"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.providerThreads[0]?.contextUsage ?? null);
        assert.isEmpty(p.visibleTurnItems);
      }),
      Story.shell(t1, (shell) => {
        assert.isNull(shell.latestVisibleMessage);
        assert.deepEqual(shell.pendingBackgroundTasks ?? [], []);
      }),
    );
  });

  it.effect("resends an edited only message in a fresh session without an empty handoff", () => {
    const t1 = Thread.ref("rollback-edit-only-message");
    return Story.make({
      name: "rollback-edit-only-message",
      providers: { codex: { scriptResumeThread: true } },
    })(
      Story.runningTurn(t1, "one"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.emit(Provider.streamEnded(t1)),

      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),

      Story.when(Thread.send(t1, "two")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.turnStarts(t1, "two"),
      Story.projection(t1, ({ contextHandoffs, turnItems }) => {
        assert.isEmpty(contextHandoffs);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  it.effect(
    "rewinds repeatedly across completed and interrupted runs without double-counting discarded turns",
    () => {
      const t1 = Thread.ref("rollback-repeated");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 3 (stopped)")),
        Story.turnStarts(t1, "turn 3 (stopped)"),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // First rewind: drop turn 3 -> rolls back to turn 2 out of 3 active provider turns.
        Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "provider_turn", appRunOrdinal: 2 },
          turnCount: 3,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["completed", "completed", "rolled_back"]),

        // Second rewind to ordinal 0: only 2 active turns remain (discarded turn 3 is not counted again).
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "thread_start", appRunOrdinal: 0 },
          turnCount: 2,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["rolled_back", "rolled_back", "rolled_back"]),
        Story.events(t1, (events) => {
          const rewound = events
            .filter((event) => event.type === "run.updated")
            .filter((event) => event.payload.status === "rolled_back");
          assert.lengthOf(rewound, 3);
          for (const event of rewound) {
            assert.equal(event.nodeId, event.payload.rootNodeId);
          }
        }),
      );
    },
  );

  it.effect("completes a side chat run with a missing checkpoint without snapshotting git", () => {
    const parent = Thread.ref("side-chat-parent");
    const side = Thread.ref("side-chat-child");
    return story(
      Story.runningTurn(parent, "parent turn"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "quick question")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.call(Provider.startTurn, { threadId: side, text: /quick question/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(side)),
      Story.emit(Provider.assistantMessage(side, "quick answer")),
      Story.emit(Provider.turnCompleted(side)),

      Story.runs(side, ["completed"]),
      Story.projection(side, (p) => {
        const run = p.runs[0];
        assert.isNotNull(run?.checkpointId ?? null);
        const checkpoint = p.checkpoints.find((cp) => cp.id === run?.checkpointId);
        assert.equal(checkpoint?.status, "missing");
      }),
    );
  });
});
