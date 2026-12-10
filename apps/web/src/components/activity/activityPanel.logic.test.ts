import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { CheckpointRef, CheckpointScopeId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveLatestChangedTurn } from "./activityPanel.logic";

function summary(
  turn: number,
  overrides: Partial<ThreadCheckpointSummary> = {},
): ThreadCheckpointSummary {
  return {
    runId: RunId.make(`run-${turn}`),
    checkpointTurnCount: turn,
    checkpointRef: CheckpointRef.make(`refs/t3/${turn}`),
    status: "ready",
    files: [],
    assistantMessageId: null,
    completedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const repository = {
  scopeId: CheckpointScopeId.make("scope-api"),
  name: "api",
  repositoryPath: "/work/api",
  cwd: "/work/api",
  baselineMissing: false,
};

describe("deriveLatestChangedTurn", () => {
  it("opens the newest changed turn's files at the paths the diff selection reads", () => {
    const changed = deriveLatestChangedTurn([
      summary(3, {
        files: [{ path: "README.md", kind: "modified", additions: 2, deletions: 1 }],
        filesTotal: { count: 5, additions: 20, deletions: 4 },
        repositories: [
          {
            ...repository,
            relativePath: "services/api",
            files: [{ path: "src/main.ts", kind: "modified", additions: 3, deletions: 0 }],
          },
          {
            ...repository,
            scopeId: CheckpointScopeId.make("scope-outside"),
            name: "outside",
            repositoryPath: "/elsewhere/outside",
            files: [{ path: "lib.ts", kind: "added", additions: 7, deletions: 0 }],
          },
        ],
      }),
      summary(4),
      summary(2, {
        files: [{ path: "old.ts", kind: "modified", additions: 1, deletions: 1 }],
      }),
    ]);

    expect(changed?.runId).toBe(RunId.make("run-3"));
    expect(
      changed?.files.map(({ displayPath, filePath, repositoryPath }) => ({
        displayPath,
        filePath,
        repositoryPath,
      })),
    ).toEqual([
      { displayPath: "README.md", filePath: "README.md", repositoryPath: null },
      {
        displayPath: "services/api/src/main.ts",
        filePath: "services/api/src/main.ts",
        repositoryPath: "/work/api",
      },
      // Outside the thread's folder: the diff opens the repository's section instead of a file.
      { displayPath: "outside/lib.ts", filePath: null, repositoryPath: "/elsewhere/outside" },
    ]);
    expect(changed?.hiddenCount).toBe(changed!.totals.count - 3);
  });

  it("is empty when no turn changed files", () => {
    expect(deriveLatestChangedTurn([summary(1), summary(2)])).toBeNull();
  });
});
