import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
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

  it.effect("rewinds a released session it cannot truncate without reopening it", () => {
    const t1 = Thread.ref("rollback-released-session");
    return Story.make({
      name: "rollback-released-session",
      providers: {
        codex: {
          capabilities: {
            checkpointing: {
              ...CodexProviderCapabilities.checkpointing,
              providerCanRollbackConversation: false,
            },
          },
          idleTimeoutMs: 60_000,
        },
      },
    })(
      Story.runningTurn(t1, "KEPT_PROMPT"),
      Story.emit(Provider.assistantMessage(t1, "KEPT_REPLY")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "DISCARDED_PROMPT")),
      Story.turnStarts(t1, "DISCARDED_PROMPT"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.advance("2 minutes"),

      Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
      Story.runs(t1, ["completed", "rolled_back"]),
      Story.projection(t1, ({ providerThreads }) => {
        assert.isNull(providerThreads[0]?.nativeThreadRef);
      }),

      Story.when(Thread.send(t1, "Edited prompt")),
      Story.turnStarts(
        t1,
        /^(?![\s\S]*DISCARDED_PROMPT)[\s\S]*KEPT_PROMPT[\s\S]*KEPT_REPLY[\s\S]*Edited prompt$/,
      ),
    );
  });

  it.effect(
    "rewinds natively when the released session was stored before the provider could",
    () => {
      const t1 = Thread.ref("rollback-outdated-capability");
      const checkpointing = {
        ...CodexProviderCapabilities.checkpointing,
        providerCanRollbackConversation: false,
      };
      return Story.make({
        name: "rollback-outdated-capability",
        providers: { codex: { capabilities: { checkpointing }, idleTimeoutMs: 60_000 } },
      })(
        Story.runningTurn(t1, "Kept"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.send(t1, "Discarded")),
        Story.turnStarts(t1, "Discarded"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.advance("2 minutes"),
        Story.projection(t1, ({ providerSessions }) => {
          assert.isFalse(
            providerSessions[0]?.capabilities.checkpointing.providerCanRollbackConversation,
          );
          // The server update: the adapter now declares native rollback, the stored row does not.
          checkpointing.providerCanRollbackConversation = true;
        }),

        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["completed", "rolled_back"]),
        Story.projection(t1, ({ providerThreads }) => {
          assert.isNotNull(providerThreads[0]?.nativeThreadRef);
        }),
      );
    },
  );

  it.effect("signs out the rewound provider, not the one used before it", () => {
    const t1 = Thread.ref("rollback-then-sign-out");
    const agent = {
      modelSelection: { instanceId: ProviderInstanceId.make("agent"), model: "test-model" },
    };
    const signOutTargets: Array<string> = [];
    return Story.make({
      name: "rollback-then-sign-out",
      providers: {
        codex: {},
        agent: {
          capabilities: {
            checkpointing: {
              ...CodexProviderCapabilities.checkpointing,
              providerCanRollbackConversation: false,
            },
          },
          idleTimeoutMs: 60_000,
        },
      },
      providerInstances: {
        getInstance: (instanceId) =>
          Effect.succeed({
            auth: {
              isLogoutPrompt: (text: string) => {
                if (text === "/logout") signOutTargets.push(instanceId);
                return false;
              },
            },
          } as unknown as ProviderInstance),
      },
    })(
      Story.runningTurn(t1, "First provider"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "Second provider", agent)),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),
      Story.turnStarts(t1, /Second provider$/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "Discarded", agent)),
      Story.turnStarts(t1, /Discarded$/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.advance("2 minutes"),

      Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
      Story.runs(t1, ["completed", "completed", "rolled_back"]),
      Story.when(Thread.send(t1, "/logout", agent)),
      Story.projection(t1, () => {
        assert.deepEqual(signOutTargets, ["agent"]);
      }),
      Story.turnStarts(t1, /\/logout$/),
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
