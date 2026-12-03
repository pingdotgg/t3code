import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  environmentConnectionOf,
  resolveThreadStatus,
  resolveTopStatus,
  sidebarThreadOf,
} from "./sidebarLogic.ts";

const thread = (status: string) =>
  sidebarThreadOf({
    id: ThreadId.make("thread-1"),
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
