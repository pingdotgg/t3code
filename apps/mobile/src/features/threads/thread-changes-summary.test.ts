import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import { makeUnsafe } from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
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
