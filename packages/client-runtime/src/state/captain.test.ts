import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { groupCaptainThreads, prepareCaptainAvatar } from "./captain.ts";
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

it("checks the owning machine before opening an avatar picker and after a reconnect", async () => {
  const ref = { environmentId, threadId: ThreadId.make("captain") };
  const supported = new Set([EnvironmentId.make("there")]);
  const canEdit = (id: EnvironmentId) => supported.has(id);
  const pick = vi.fn(async () => "image");
  expect(await prepareCaptainAvatar(ref, pick, canEdit)).toBeUndefined();
  expect(pick).not.toHaveBeenCalled();
  expect(await prepareCaptainAvatar(ref, null, canEdit)).toBeUndefined();
  supported.add(environmentId);
  const pending = prepareCaptainAvatar(ref, pick, canEdit);
  expect(pick).toHaveBeenCalledOnce();
  supported.delete(environmentId);
  expect(await pending).toBeUndefined();
});

it("discards a slow avatar replacement after a newer edit on the same captain", async () => {
  const ref = { environmentId, threadId: ThreadId.make("captain") };
  const slow = Promise.withResolvers<string>();
  const canEdit = () => true;
  const first = prepareCaptainAvatar(ref, () => slow.promise, canEdit);
  const other = prepareCaptainAvatar(
    { ...ref, environmentId: EnvironmentId.make("there") },
    () => slow.promise,
    canEdit,
  );
  expect(await prepareCaptainAvatar(ref, null, canEdit)).toBeNull();
  slow.resolve("image");
  expect(await first).toBeUndefined();
  expect(await other).toBe("image");
});
