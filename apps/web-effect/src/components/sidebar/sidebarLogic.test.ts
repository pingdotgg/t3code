import {
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { activeOrderKeyAt } from "@t3tools/client-runtime/state/thread-sort";
import { assert, describe, it } from "@effect/vitest";

import { projectShellSnapshot } from "../../model.ts";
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

const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShell);

describe("pending requests from the shell, as apps/web (#51045)", () => {
  const shell = (id: string, fields: object = {}) =>
    decodeShell({
      id,
      projectId: "proj-1",
      title: id,
      providerInstanceId: "devReplay",
      modelSelection: { instanceId: "devReplay", model: "showcase" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      latestRunId: null,
      activeRunId: null,
      status: "completed",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...fields,
    });
  const statuses = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Object.fromEntries(
      projectShellSnapshot(memoryEnvironmentId, {
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        threads,
        archivedThreads: [],
      }).threads.map((row) => [row.id, resolveThreadStatus(sidebarThreadOf(row))]),
    );

  it("asks for input while the agent waits on work only the user can finish", () => {
    const login = (needsUserAction: object) => ({
      pendingBackgroundTasks: [
        { taskId: "login", kind: "command", awaited: true, ...needsUserAction },
      ],
    });
    assert.deepStrictEqual(statuses([shell("plain", login({}))]), { plain: "waiting" });
    assert.deepStrictEqual(
      statuses([
        shell("login", login({ needsUserAction: true, needsUserActionAt: "2026-12-07T11:00:00Z" })),
      ]),
      { login: "input" },
    );
  });

  it("flags a parent while its subagent waits on the user", () => {
    const parent = shell("parent");
    const child = shell("child", {
      lineage: {
        rootThreadId: "parent",
        parentThreadId: "parent",
        relationshipToParent: "subagent",
      },
      pendingBackgroundTasks: [
        {
          taskId: "login",
          kind: "command",
          awaited: true,
          needsUserAction: true,
          needsUserActionAt: "2026-12-07T11:00:00Z",
        },
      ],
    });
    assert.strictEqual(statuses([parent, child]).parent, "input");
  });
});
