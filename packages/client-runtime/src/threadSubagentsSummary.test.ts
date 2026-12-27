import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import { deriveThreadSubagentsOverview } from "./state/threadSubagents.ts";
import {
  groupThreadAgents,
  summarizeThreadSubagents,
  threadAgentCounts,
} from "./threadSubagentsSummary.ts";

describe("thread agents", () => {
  it("keeps queued and parked children distinct and sorts by start or completion without mutating the input", () => {
    const agent = (status: OrchestrationV2TurnItemStatus, start: number, end?: number) => ({
      status,
      startedAt: DateTime.makeUnsafe(start),
      completedAt: end === undefined ? null : DateTime.makeUnsafe(end),
      updatedAt: DateTime.makeUnsafe(100 - start),
    });
    const older = agent("running", 1);
    const newer = agent("running", 2);
    const parked = { ...agent("idle", 3), parked: true };
    const rows = Object.freeze([
      older,
      agent("completed", 2, 4),
      newer,
      parked,
      agent("pending", 1),
      agent("idle", 2),
      agent("failed", 1, 6),
      agent("cancelled", 3, 5),
      agent("interrupted", 4, 5),
    ]);
    const summary = summarizeThreadSubagents(rows);
    expect(summary).toMatchObject({
      runningCount: 2,
      waitingCount: 1,
      idleCount: 2,
      doneCount: 4,
      totalCount: 9,
    });
    expect(summary.sections.map(({ key, rows }) => [key, rows.map((row) => row.status)])).toEqual([
      ["running", ["running", "running"]],
      ["waiting", ["idle"]],
      ["idle", ["idle", "pending"]],
      ["done", ["failed", "cancelled", "interrupted", "completed"]],
    ]);
    expect(summary.sections[0]?.rows).toEqual([newer, older]);
  });

  it("surfaces a nested approval independently of its completed parent in the header, list and search", () => {
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("review"),
      title: "Review",
      creationSource: "mcp" as const,
      status: "completed" as const,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const helper = {
      ...child,
      id: ThreadId.make("helper"),
      title: "Run checks",
      lineage: { ...child.lineage, parentThreadId: child.id },
      status: "running" as const,
      activityRunStatus: "running" as const,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("approval"),
        kind: "command" as const,
        createdAt: v2Now,
      },
    };
    const input = { currentThreadId: v2ThreadShell.id, projection: null, shells: [child, helper] };
    const counts = threadAgentCounts(input);
    expect(counts).toEqual({
      runningCount: 0,
      waitingCount: 1,
      idleCount: 0,
      doneCount: 1,
      totalCount: 2,
    });
    const overview = deriveThreadSubagentsOverview(input);
    expect(groupThreadAgents(overview).items.map((item) => item.key)).toEqual([
      "waiting",
      "thread:helper",
      "done",
      "thread:review",
    ]);
    expect(groupThreadAgents(overview, "checks").waitingCount).toBe(1);
    expect(threadAgentCounts({ ...input, shells: [child] })).toMatchObject({
      doneCount: 1,
      totalCount: 1,
    });
    expect(threadAgentCounts({ ...input, shells: [] })).toBeNull();
  });
});
