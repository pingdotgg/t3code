import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";

import {
  deriveSubagentsPanel,
  deriveSubagentsSummary,
  descendantSubagentShells,
  hiddenThreadIds,
  formatCompactPreview,
} from "./subagentsOverview.ts";
import { hiddenThreadTags } from "../../model.ts";

const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShell);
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
const childOf = (id: string, parent: string, fields: object = {}) =>
  shell(id, {
    lineage: { rootThreadId: "parent", parentThreadId: parent, relationshipToParent: "subagent" },
    ...fields,
  });
const waitingOnUser = {
  pendingBackgroundTasks: [
    {
      taskId: "login",
      kind: "command",
      awaited: true,
      needsUserAction: true,
      needsUserActionAt: "2026-12-07T11:00:00Z",
    },
  ],
};

describe("apps/web ThreadSubagentsPanel's rows and its tab (#49751)", () => {
  const parent = shell("parent");
  const child = childOf("child", "parent");
  const grandchild = childOf("grandchild", "child", waitingOnUser);
  const projection = {
    thread: {
      id: ThreadId.make("parent"),
      branch: null,
      createdAt: DateTime.makeUnsafe("2026-12-07T09:00:00.000Z"),
    },
    runs: [],
    subagents: [],
  };

  it("leaves out subagents the tag filter hides with their parent, as apps/web isThreadHidden", () => {
    const tagged = [shell("parent", { tags: ["private"] }), child, grandchild];
    const environmentId = EnvironmentId.make("env-1");
    const panel = (tags: ReadonlyArray<string> | null) =>
      deriveSubagentsPanel({
        projection,
        shell: parent,
        descendants: descendantSubagentShells(tagged, ThreadId.make("parent")),
        reopenedRemoteTaskIds: new Set(),
        read: "settled",
        hidden: hiddenThreadIds(environmentId, tagged, tags),
        m: mSource,
      });
    assert.strictEqual(
      hiddenThreadTags({ hideTaggedThreads: true, hiddenThreadTags: [" private", " "] })?.join(),
      "private",
    );
    assert.isNull(hiddenThreadTags({ hideTaggedThreads: false, hiddenThreadTags: ["private"] }));
    assert.strictEqual(panel(null).rows.length, 2);
    assert.strictEqual(panel(["private"]).rows.length, 0);
    assert.strictEqual(panel(["work"]).rows.length, 2);
  });
});

it("hides the Subagents tab once a settled family read shows the only settled child archived, as apps/web (#59734)", () => {
  const at = DateTime.makeUnsafe("2026-12-07T10:00:00.000Z");
  const projection = {
    thread: {
      id: ThreadId.make("parent"),
      branch: null,
      createdAt: DateTime.makeUnsafe("2026-12-07T09:00:00.000Z"),
    },
    runs: [{ id: RunId.make("run-1"), status: "completed", ordinal: 1, startedAt: at }] as never,
    subagents: [
      {
        id: NodeId.make("worker"),
        threadId: ThreadId.make("parent"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-1"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: ThreadId.make("archived-child"),
        nativeTaskRef: null,
        prompt: "Do the thing",
        title: "Worker",
        model: "gpt-5.4",
        status: "completed" as const,
        result: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      },
    ],
  };
  // Archiving removes the child's shell; the parent keeps its subagent record.
  const summary = (childShellsComplete: boolean) =>
    deriveSubagentsSummary({
      projection,
      shell: shell("parent"),
      descendants: [],
      reopenedRemoteTaskIds: new Set(),
      excludedChildIds: childShellsComplete ? new Set([ThreadId.make("archived-child")]) : null,
    });
  assert.strictEqual(summary(true).available, false);
  // A pending or failed family read cannot prove the child is gone.
  assert.strictEqual(summary(false).available, true);
});

it("a compact row drops the whole model notice for a dotted version, as apps/web (#59493)", () => {
  assert.strictEqual(
    formatCompactPreview(
      "Requested model gpt-5.5; the provider reported running gpt-5.4-mini. Found the bug.",
    ),
    "Found the bug.",
  );
});

it("an app-owned subagent keeps the model it recorded, not its child thread's, as apps/web (#62504)", () => {
  const at = DateTime.makeUnsafe("2026-12-07T10:00:00.000Z");
  const projection = {
    thread: {
      id: ThreadId.make("parent"),
      branch: null,
      createdAt: DateTime.makeUnsafe("2026-12-07T09:00:00.000Z"),
    },
    runs: [{ id: RunId.make("run-1"), status: "completed", ordinal: 1, startedAt: at }] as never,
    subagents: [
      {
        id: NodeId.make("worker"),
        threadId: ThreadId.make("parent"),
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-1"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: ThreadId.make("child"),
        nativeTaskRef: null,
        prompt: "Do the thing",
        title: "Worker",
        model: "gpt-legacy",
        status: "completed" as const,
        result: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      },
    ],
  };
  const [row] = deriveSubagentsPanel({
    projection,
    shell: shell("parent"),
    descendants: [childOf("child", "parent")],
    reopenedRemoteTaskIds: new Set(),
    read: "settled",
    hidden: new Set(),
    m: mSource,
  }).rows;
  assert.strictEqual(row?.model, "gpt-legacy");
  // The child's own selection would name a different model.
  assert.isNull(row?.modelSelection);
});
