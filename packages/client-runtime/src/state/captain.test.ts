import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { groupCaptainThreads, threadDeletionMessage } from "./captain.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
): ThreadSubagentOverviewRow => {
  const active = status === "running" || status === "pending" || status === "waiting";
  return {
    key: id,
    depth,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: ThreadId.make(id),
    subagent: null,
    rawSubagent: null,
    childShell: null,
    workflowGroup: null,
    stopTarget: null,
    status,
    active,
    subtreeActive: active,
    childCount: 0,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    sortTimeMs: 0,
  };
};

describe("a captain's threads by group", () => {
  it("leaves out what its threads' subagents finished, and keeps those at work, failed or asking", () => {
    const groups = groupCaptainThreads(
      [
        row("own-done", 0, "completed"),
        row("old-done", 1, "completed"),
        row("old-idle", 1, "idle"),
        row("own-idle", 0, "idle"),
        row("nested-running", 1, "running"),
        row("nested-failed", 1, "failed"),
        row("nested-asking", 2, "idle"),
      ],
      [{ environmentId, id: ThreadId.make("nested-asking") }],
      environmentId,
    );
    expect(
      Object.fromEntries([...groups].map(([group, rows]) => [group, rows.map(({ key }) => key)])),
    ).toEqual({
      needsYou: ["nested-asking"],
      working: ["nested-running"],
      waiting: [],
      failed: ["nested-failed"],
      done: ["own-done"],
      stopped: ["own-idle"],
    });
  });
});

describe("the text that confirms deleting threads", () => {
  const plain = { captain: null };
  const captain = { captain: { promotedAt: "2026-04-10T12:00:00.000Z" } };
  const warning = "Deleting a captain also deletes the threads it runs on the same machine.";

  it("says that a captain's threads go too, also when it is one of several", () => {
    expect(threadDeletionMessage("Gone.", [captain], mSource)).toBe(`Gone.\n${warning}`);
    expect(threadDeletionMessage("Gone.", [plain, captain], mSource)).toBe(`Gone.\n${warning}`);
  });

  it("stays the same for other threads", () => {
    expect(threadDeletionMessage("Gone.", [plain], mSource)).toBe("Gone.");
  });
});
