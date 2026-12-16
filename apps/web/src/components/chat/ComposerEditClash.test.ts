import type { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { findEditClash } from "./ComposerEditClash";

type Shell = Parameters<typeof findEditClash>[0][number];

function shell(id: string, overrides: Partial<Shell> = {}): Shell {
  return {
    id: id as ThreadId,
    title: id,
    worktreePath: null,
    archivedAt: null,
    deletedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id as ThreadId },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    latestRun: null,
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: "codex",
      providerName: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    remoteWorking: false,
    ...overrides,
  } as Shell;
}

const self = { id: "self" as ThreadId, worktreePath: null };

it("flags another working thread in the same folder only", () => {
  expect(findEditClash([shell("other")], self)?.title).toBe("other");
  expect(findEditClash([shell("other", { worktreePath: "/wt" })], self)).toBeNull();
  expect(findEditClash([shell("self")], self)).toBeNull();
  expect(
    findEditClash([shell("other", { archivedAt: "2026-01-01T00:00:00.000Z" })], self),
  ).toBeNull();
  expect(
    findEditClash(
      [
        shell("child", {
          lineage: {
            parentThreadId: self.id,
            relationshipToParent: "subagent",
            rootThreadId: self.id,
          },
        }),
      ],
      self,
    ),
  ).toBeNull();
});
