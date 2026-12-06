import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2TurnItem,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import { makeUnsafe } from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  createThreadTurnChangesCache,
  deriveThreadTurnChangeSummaries,
  findDirtyTrackedThreadWorktree,
  resolveThreadChangeSummary,
} from "./thread-changes-summary";

function checkpoint(
  turn: number,
  totals?: OrchestrationV2Checkpoint["filesTotal"],
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`checkpoint-${turn}`),
    threadId: ThreadId.make("thread"),
    scopeId: CheckpointScopeId.make("root"),
    runId: RunId.make(`run-${turn}`),
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: turn,
    appRunOrdinal: turn,
    ref: CheckpointRef.make(`refs/t3/checkpoints/${turn}`),
    status: "ready",
    files: totals ? [{ path: "src/index.ts", kind: "modified", additions: 1, deletions: 0 }] : [],
    ...(totals ? { filesTotal: totals } : {}),
    capturedAt: makeUnsafe("2026-12-04T12:00:00Z"),
  };
}

describe("thread changes pill summary", () => {
  it("keeps the worktree totals and review section together when there are uncommitted changes", () => {
    const git: Pick<VcsStatusLocalResult, "isRepo" | "workingTree"> = {
      isRepo: true,
      workingTree: {
        files: [{ path: "app.ts", insertions: 3, deletions: 5 }],
        insertions: 3,
        deletions: 5,
      },
    };
    expect(
      resolveThreadChangeSummary(
        git,
        {
          checkpoints: [checkpoint(2, { count: 10, additions: 20, deletions: 0 })],
          checkpointScopes: [],
        },
        { cwd: "/workspace/api", status: git },
      ),
    ).toEqual({
      sectionId: "git:working-tree",
      kind: "working-tree",
      count: 1,
      additions: 3,
      deletions: 5,
    });
  });

  it.each([true, false])(
    "prefers a dirty tracked repository to turn history (root isRepo: %s)",
    (isRepo) => {
      const root = { isRepo, workingTree: { files: [], insertions: 0, deletions: 0 } };
      const api = {
        cwd: "/workspace/api",
        status: {
          isRepo: true,
          workingTree: {
            files: [{ path: "app.ts", insertions: 4, deletions: 2 }],
            insertions: 4,
            deletions: 2,
          },
        },
      };
      expect(
        resolveThreadChangeSummary(
          root,
          {
            checkpoints: [checkpoint(1, { count: 10, additions: 20, deletions: 0 })],
            checkpointScopes: [],
          },
          api,
        ),
      ).toEqual({
        sectionId: "git:working-tree:/workspace/api",
        kind: "working-tree",
        repositoryCwd: "/workspace/api",
        count: 1,
        additions: 4,
        deletions: 2,
      });
    },
  );

  it("skips the root and checks no further repositories after choosing a live destination", () => {
    const dirty = {
      isRepo: true,
      workingTree: {
        rootPath: "/workspace",
        files: [{ path: "app.ts", insertions: 4, deletions: 2 }],
        insertions: 4,
        deletions: 2,
      },
    };
    const paths = ["/workspace", "/workspace-alias", "/workspace/api", "/workspace/web"];
    const checked: string[] = [];
    expect(
      findDirtyTrackedThreadWorktree(
        paths.map((cwd) => ({ cwd })),
        "/workspace",
        "/workspace",
        (cwd) => {
          checked.push(cwd);
          return cwd === "/workspace-alias"
            ? dirty
            : { ...dirty, workingTree: { ...dirty.workingTree, rootPath: cwd } };
        },
      ),
    ).toMatchObject({ cwd: "/workspace/api" });
    expect(checked).toEqual(["/workspace-alias", "/workspace/api"]);
  });

  it("waits for tracked repository status before falling back to history", () => {
    const git = { isRepo: true, workingTree: { files: [], insertions: 0, deletions: 0 } };
    expect(
      resolveThreadChangeSummary(
        git,
        {
          checkpoints: [checkpoint(1, { count: 3, additions: 8, deletions: 0 })],
          checkpointScopes: [],
        },
        "pending",
      ),
    ).toBeNull();
  });

  it("uses recorded totals for the latest changed turn when the worktree is clean", () => {
    const git = { isRepo: true, workingTree: { files: [], insertions: 0, deletions: 0 } };
    const totals = { count: 19, additions: 69, deletions: 108 };
    expect(
      resolveThreadChangeSummary(git, {
        checkpoints: [
          checkpoint(1, { count: 2, additions: 8, deletions: 1 }),
          checkpoint(3),
          checkpoint(2, totals),
        ],
        checkpointScopes: [],
      }),
    ).toEqual({ sectionId: "turn:2", kind: "turn", ...totals });
  });

  it("uses repository checkpoint totals for a workspace without a root Git checkout", () => {
    const root = { ...checkpoint(1), status: "missing" as const };
    const repository = {
      ...checkpoint(1, { count: 3, additions: 11, deletions: 4 }),
      id: CheckpointId.make("repository-checkpoint"),
      scopeId: CheckpointScopeId.make("repository"),
      appRunOrdinal: null,
    };
    const rootScope: OrchestrationV2CheckpointScope = {
      id: root.scopeId,
      threadId: root.threadId,
      runId: null,
      nodeId: root.nodeId,
      parentScopeId: null,
      providerThreadId: null,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/workspace",
      createdAt: root.capturedAt,
    };
    expect(
      resolveThreadChangeSummary(
        { isRepo: false, workingTree: { files: [], insertions: 0, deletions: 0 } },
        {
          checkpoints: [root, repository],
          checkpointScopes: [
            rootScope,
            {
              ...rootScope,
              id: repository.scopeId,
              parentScopeId: rootScope.id,
              kind: "manual",
              advancesAppRunCount: false,
              cwd: "/workspace/api",
              repositoryPath: "/workspace/api",
            },
          ],
        },
      ),
    ).toEqual({ sectionId: "turn:1", kind: "turn", count: 3, additions: 11, deletions: 4 });
  });

  it("waits for Git status before picking a historical turn", () => {
    expect(
      resolveThreadChangeSummary(null, {
        checkpoints: [checkpoint(1, { count: 3, additions: 8, deletions: 0 })],
        checkpointScopes: [],
      }),
    ).toBeNull();
  });

  it("omits the pill when a clean worktree has no recorded changes", () => {
    expect(
      resolveThreadChangeSummary(
        { isRepo: true, workingTree: { files: [], insertions: 0, deletions: 0 } },
        { checkpoints: [checkpoint(1)], checkpointScopes: [] },
      ),
    ).toBeNull();
  });
});

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

function fileChange(
  id: string,
  path: string,
  ordinal: number,
  props: Partial<FileChange> = {},
): FileChange {
  const stamp = makeUnsafe("2026-12-04T12:00:00Z");
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: stamp,
    updatedAt: stamp,
    type: "file_change",
    fileName: path,
    ...props,
  };
}

const rootCheckpointScope: OrchestrationV2CheckpointScope = {
  id: CheckpointScopeId.make("root"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: NodeId.make("node"),
  parentScopeId: null,
  providerThreadId: null,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd: "/workspace",
  createdAt: makeUnsafe("2026-12-04T12:00:00Z"),
};

const trackedScope: OrchestrationV2CheckpointScope = {
  ...rootCheckpointScope,
  id: CheckpointScopeId.make("repository"),
  parentScopeId: rootCheckpointScope.id,
  kind: "manual",
  advancesAppRunCount: false,
  cwd: "/workspace/api",
  repositoryPath: "/workspace/api",
};

describe("per-turn file changes", () => {
  const runId = RunId.make("run-1");
  it("counts completed files once per repository without inventing live line totals", () => {
    const summaries = deriveThreadTurnChangeSummaries({
      projection: { checkpoints: [], checkpointScopes: [rootCheckpointScope, trackedScope] },
      workspaceRoot: "/workspace",
      observedItems: [
        fileChange("root", "src/index.ts", 1, { additions: 40, deletions: 8 }),
        fileChange("edit", "src/./index.ts", 2, { additions: 2, deletions: 2 }),
        fileChange("absolute", "/workspace/api/src/index.ts", 3),
        fileChange("relative", "api/src/index.ts", 4),
        fileChange("failed", "failed.ts", 5, { status: "failed" }),
        fileChange("pending", "pending.ts", 6, { status: "running" }),
        fileChange("outside", "/other-repo/another.ts", 7),
        fileChange("unspecified", "Edit result", 8),
      ],
    });
    expect(summaries.get(runId)).toEqual({
      runId,
      sectionId: null,
      count: 2,
      additions: null,
      deletions: null,
      groups: [
        { id: ".", name: "workspace", files: [{ path: "src/index.ts" }] },
        { id: "/workspace/api", name: "api", files: [{ path: "src/index.ts" }] },
      ],
    });
  });

  it("resolves late revisions and a recorded rename without counting the old path twice", () => {
    const summaries = deriveThreadTurnChangeSummaries({
      projection: null,
      workspaceRoot: "/workspace",
      observedItems: [
        fileChange("source", "old.ts", 1),
        fileChange("rename", "old.ts", 2, {
          updatedAt: makeUnsafe("2026-12-04T12:00:03Z"),
          changes: [{ path: "new.ts", oldPath: "old.ts", operation: "update" }],
        }),
        fileChange("rename", "old.ts", 2, { status: "running" }),
      ],
    });
    expect(summaries.get(runId)).toMatchObject({
      count: 1,
      groups: [{ files: [{ path: "new.ts" }] }],
    });
  });

  it("uses net checkpoint totals and the review path across repositories", () => {
    const root = checkpoint(1, { count: 3, additions: 8, deletions: 5 });
    const repo = {
      ...checkpoint(1, { count: 1, additions: 3, deletions: 2 }),
      id: CheckpointId.make("repository-checkpoint"),
      scopeId: trackedScope.id,
      appRunOrdinal: null,
    };
    const summaries = deriveThreadTurnChangeSummaries({
      projection: {
        checkpoints: [root, repo],
        checkpointScopes: [rootCheckpointScope, trackedScope],
      },
      workspaceRoot: "/workspace",
      observedItems: [fileChange("reverted", "reverted.ts", 1)],
    });
    expect(summaries.get(runId)).toMatchObject({
      sectionId: "turn:1",
      count: 4,
      additions: 11,
      deletions: 7,
      groups: [
        { files: [{ path: "src/index.ts", reviewPath: "src/index.ts" }] },
        { files: [{ path: "src/index.ts", reviewPath: "api/src/index.ts" }] },
      ],
    });
  });

  it("does not leave a stale observed edit after a ready empty checkpoint", () => {
    expect(
      deriveThreadTurnChangeSummaries({
        projection: { checkpoints: [checkpoint(1)], checkpointScopes: [] },
        workspaceRoot: "/workspace",
        observedItems: [fileChange("reverted", "reverted.ts", 1)],
      }).size,
    ).toBe(0);
  });

  it("keeps only observed files from an uncaptured repository when the root capture is clean", () => {
    const failedRepo = {
      ...checkpoint(1),
      id: CheckpointId.make("failed-repository-checkpoint"),
      scopeId: trackedScope.id,
      appRunOrdinal: null,
      status: "error" as const,
    };
    const changes = deriveThreadTurnChangeSummaries({
      projection: {
        checkpoints: [checkpoint(1), failedRepo],
        checkpointScopes: [rootCheckpointScope, trackedScope],
      },
      workspaceRoot: "/workspace",
      observedItems: [
        fileChange("reverted", "root.ts", 1),
        fileChange("not-captured", "api/temporary.ts", 2),
      ],
    });
    expect(changes.get(runId)).toMatchObject({
      sectionId: null,
      count: 1,
      additions: null,
      deletions: null,
      groups: [{ id: "/workspace/api", files: [{ path: "temporary.ts" }] }],
    });
  });

  it("retains unchanged run and list identities through repeated updates", () => {
    const summarize = createThreadTurnChangesCache();
    const input = {
      projection: null,
      workspaceRoot: "/workspace",
      observedItems: [fileChange("first", "a.ts", 1)],
    };
    const before = summarize(input);
    const later = summarize({ ...input, observedItems: [...input.observedItems] });
    expect(later).toBe(before);
    const newerRunId = RunId.make("run-2");
    const next = summarize({
      ...input,
      observedItems: [
        ...input.observedItems,
        fileChange("second", "b.ts", 1, { runId: newerRunId }),
      ],
    });
    expect(next.get(runId)).toBe(before.get(runId));
    expect(next.get(newerRunId)?.count).toBe(1);
  });

  it("short-circuits checkpoint recomputation when streaming yields identical file_change items", () => {
    const summarize = createThreadTurnChangesCache();
    let checkpointReadCount = 0;
    const rawCheckpoint = checkpoint(1, { count: 2, additions: 5, deletions: 1 });
    const trackedCheckpoint = Object.defineProperty({ ...rawCheckpoint }, "filesTotal", {
      enumerable: true,
      get() {
        checkpointReadCount += 1;
        return rawCheckpoint.filesTotal;
      },
    });
    const checkpoints = [trackedCheckpoint];
    const checkpointScopes = [rootCheckpointScope];
    const secondRunId = RunId.make("run-2");
    const observed = fileChange("edit-1", "src/a.ts", 1, { runId: secondRunId });

    const initial = summarize({
      projection: { checkpoints, checkpointScopes },
      workspaceRoot: "/workspace",
      observedItems: [observed],
    });
    const readsAfterInitial = checkpointReadCount;
    expect(readsAfterInitial).toBeGreaterThan(0);

    // Simulates a new feed array on every streaming token with identical file_change references.
    const streamed = summarize({
      projection: { checkpoints, checkpointScopes },
      workspaceRoot: "/workspace",
      observedItems: [observed],
    });
    expect(streamed).toBe(initial);
    expect(checkpointReadCount).toBe(readsAfterInitial);

    // Adding a new file_change reuses cached checkpoints without rescanning them.
    const nextObserved = fileChange("edit-2", "src/b.ts", 2, { runId: secondRunId });
    const afterEdit = summarize({
      projection: { checkpoints, checkpointScopes },
      workspaceRoot: "/workspace",
      observedItems: [observed, nextObserved],
    });
    expect(checkpointReadCount).toBe(readsAfterInitial);
    expect(afterEdit.get(runId)).toBe(initial.get(runId));
    expect(afterEdit.get(secondRunId)?.count).toBe(2);
  });
});
