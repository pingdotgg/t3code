import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { activeOrderKeyAt } from "@t3tools/client-runtime/state/thread-sort";
import { assert, describe, it } from "@effect/vitest";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  environmentConnectionOf,
  partitionThreads,
  resolveThreadStatus,
  resolveTopStatus,
  sidebarThreadOf,
} from "./sidebarLogic.ts";

const thread = (status: string, id = "thread-1", fields: object = {}) =>
  sidebarThreadOf({
    ...fields,
    id: ThreadId.make(id),
    environmentId: memoryEnvironmentId,
    projectId: ProjectId.make("proj-1"),
    title: "Try Effect UI",
    status,
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    updatedAt: "2026-11-26T03:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
  });

const topLabel = (status: string, phase: string) => {
  const row = thread(status);
  return resolveTopStatus({
    thread: row,
    status: resolveThreadStatus(row),
    isUnread: false,
    isWoke: false,
    connection: environmentConnectionOf({ phase, attempt: 2, error: null }),
  })?.label;
};

describe("sidebar rows", () => {
  it("say a running thread's environment is down, as apps/web's rows do", () => {
    assert.strictEqual(topLabel("running", "backoff"), "Reconnecting");
    assert.strictEqual(topLabel("running", "offline"), "Offline");
    assert.strictEqual(topLabel("running", "connected"), "Working");
    // An idle thread has nothing to lose, so it keeps its own status.
    assert.isUndefined(topLabel("idle", "offline"));
  });
});

describe("active order", () => {
  it("keeps a thread where it was dropped while the Working shelf is on, as apps/web", () => {
    const returnedEarlier = thread("idle", "dropped", {
      createdAt: "2026-12-01T00:00:00.000Z",
      activeOrderKey: activeOrderKeyAt(Date.parse("2026-12-06T00:00:00.000Z")),
      activeOrderAt: "2026-12-06T00:00:00.000Z",
    });
    const returnedLater = thread("idle", "returned", {
      createdAt: "2026-12-05T00:00:00.000Z",
    });
    const order = partitionThreads({
      threads: [returnedLater, returnedEarlier],
      projectScope: [],
      workingShelf: true,
      now: "2026-12-07T00:00:00.000Z",
    }).active.map((row) => row.id);
    assert.deepStrictEqual(order, ["dropped", "returned"]);
  });
});
