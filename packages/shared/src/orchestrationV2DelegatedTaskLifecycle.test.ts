import { assert, describe, it } from "vite-plus/test";
import {
  CommandId,
  NodeId,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  delegatedTaskLifecycle,
  hasStoppedDelegatedTasks,
  liveDelegatedTaskStatus,
  resumeDelegatedTask,
  stopDelegatedTask,
} from "./orchestrationV2DelegatedTaskLifecycle.ts";

const startedAt = DateTime.makeUnsafe("2026-12-01T06:00:00.000Z");
const stoppedAt = DateTime.makeUnsafe("2026-12-01T06:46:41.000Z");
const resumedAt = DateTime.makeUnsafe("2026-12-01T06:50:00.000Z");
const stopCommandId = CommandId.make("command:stop-parent");

const task = (overrides: Partial<OrchestrationV2Subagent> = {}): OrchestrationV2Subagent => ({
  id: NodeId.make("node:task"),
  threadId: ThreadId.make("thread:parent"),
  runId: RunId.make("run:parent"),
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: ThreadId.make("thread:child"),
  nativeTaskRef: null,
  prompt: "Fix the flaky test.",
  title: null,
  model: null,
  completionWake: "always",
  completionDelivery: { state: "pending", observedByRunId: null },
  status: "running",
  result: null,
  startedAt,
  completedAt: null,
  updatedAt: startedAt,
  ...overrides,
});

describe("delegated task lifecycle", () => {
  it("Stop turns a task whose result the parent is owed into a stopped one naming the Stop", () => {
    const live = task();
    assert.equal(delegatedTaskLifecycle(live), "live");
    const stopped = stopDelegatedTask(live, stopCommandId, stoppedAt);
    assert.equal(delegatedTaskLifecycle(stopped), "stopped");
    assert.equal(stopped.stoppedBy, stopCommandId);
    assert.deepEqual(stopped.completionDelivery, { state: "disposed", observedByRunId: null });
    // The child's own end still settles a stopped task; it stays stopped until Resume.
    const ended: OrchestrationV2Subagent = {
      ...stopped,
      status: "interrupted",
      completedAt: stoppedAt,
    };
    assert.equal(delegatedTaskLifecycle(ended), "stopped");
  });

  it("Resume reopens a task its Stop interrupted as live work with no result, exactly once", () => {
    const stopped = {
      ...stopDelegatedTask(task(), stopCommandId, stoppedAt),
      status: "interrupted" as const,
      result: "Halfway through.\n\nStopped by user",
      completedAt: stoppedAt,
    };
    const reopened = resumeDelegatedTask(stopped, { type: "live", status: "running" }, resumedAt);
    assert.isDefined(reopened);
    assert.equal(delegatedTaskLifecycle(reopened!), "live");
    assert.equal(reopened!.status, "running");
    assert.isNull(reopened!.result);
    assert.isNull(reopened!.completedAt);
    assert.isUndefined(reopened!.stoppedBy);
    assert.deepEqual(reopened!.completionDelivery, { state: "pending", observedByRunId: null });

    assert.isUndefined(
      resumeDelegatedTask(reopened!, { type: "live", status: "running" }, resumedAt),
      "a second Resume reopened the task again",
    );
    assert.isUndefined(resumeDelegatedTask(reopened!, { type: "redeliver" }, resumedAt));
  });

  it("Resume owes the parent the result of a task whose child finished after the Stop", () => {
    const finished = {
      ...stopDelegatedTask(task(), stopCommandId, stoppedAt),
      status: "completed" as const,
      result: "CHILD_DONE",
      completedAt: stoppedAt,
    };
    const redelivered = resumeDelegatedTask(finished, { type: "redeliver" }, resumedAt);
    assert.equal(redelivered?.status, "completed");
    assert.equal(redelivered?.result, "CHILD_DONE");
    assert.isUndefined(redelivered?.stoppedBy);
    assert.deepEqual(redelivered?.completionDelivery, { state: "pending", observedByRunId: null });
    assert.equal(delegatedTaskLifecycle(redelivered!), "finished");
  });

  it("keeps a task the Stop never reached working when Resume reopens it", () => {
    const stillRunning = stopDelegatedTask(task(), stopCommandId, stoppedAt);
    const reopened = resumeDelegatedTask(stillRunning, { type: "redeliver" }, resumedAt);
    assert.equal(reopened?.status, "running");
    assert.isNull(reopened?.result);
    assert.equal(reopened?.completionDelivery?.state, "pending");
  });

  it("leaves finished and cancelled tasks to their end", () => {
    const delivered = task({
      status: "completed",
      result: "done",
      completedAt: stoppedAt,
      completionDelivery: { state: "delivered", observedByRunId: null },
    });
    assert.equal(delegatedTaskLifecycle(delivered), "finished");
    assert.isUndefined(resumeDelegatedTask(delivered, { type: "redeliver" }, resumedAt));

    // A cancel after the Stop finishes the task, so Resume does not undo the cancel.
    const cancelled = {
      ...stopDelegatedTask(task(), stopCommandId, stoppedAt),
      status: "interrupted" as const,
      cancelledRunId: RunId.make("run:child"),
    };
    assert.equal(delegatedTaskLifecycle(cancelled), "finished");
    assert.isUndefined(
      resumeDelegatedTask(cancelled, { type: "live", status: "running" }, resumedAt),
    );
  });

  it("tells a client its thread has tasks a Stop ended until Resume reopens them", () => {
    const stopped = stopDelegatedTask(task(), stopCommandId, stoppedAt);
    assert.isTrue(hasStoppedDelegatedTasks({ subagents: [task(), stopped] }));
    const reopened = resumeDelegatedTask(stopped, { type: "redeliver" }, resumedAt)!;
    assert.isFalse(hasStoppedDelegatedTasks({ subagents: [task(), reopened] }));
    assert.isFalse(
      hasStoppedDelegatedTasks({ subagents: [{ ...stopped, origin: "provider_native" }] }),
    );
  });

  it("names a reopened task's status after the child run that continues it", () => {
    assert.equal(liveDelegatedTaskStatus({ status: "queued", queueHeld: true }), "idle");
    assert.equal(liveDelegatedTaskStatus({ status: "queued" }), "pending");
    assert.equal(liveDelegatedTaskStatus({ status: "waiting" }), "waiting");
    assert.equal(liveDelegatedTaskStatus({ status: "starting" }), "running");
  });
});
