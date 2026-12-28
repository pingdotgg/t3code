import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { mSource } from "gt-i18n";
import { buildNotchIslandSnapshot, islandItems } from "./notchIsland.ts";
import { presentThreadShell } from "./state/models.ts";
import { v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

it("counts work beyond the island's four rows and routes approvals by environment", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const thread = { ...v2ThreadShell, id: ThreadId.make("same") };
  const working = Array.from({ length: 5 }, (_, i) =>
    presentThreadShell(local, {
      ...thread,
      id: ThreadId.make(String(i)),
      status: "running",
      activityRunStatus: "running",
    }),
  );
  const snapshot = buildNotchIslandSnapshot(
    [
      ...working,
      ...[local, remote].map((id) => ({
        ...presentThreadShell(id, thread),
        hasPendingApprovals: true,
      })),
    ],
    [],
    { now: "2026-06-20T12:00:00.000Z", liveEnvironmentIds: new Set([local, remote]) },
  );
  expect(snapshot).toMatchObject({ lead: "needs-you", count: 2, working: 5 });
  expect(snapshot.rows).toHaveLength(4);
  expect(snapshot.rows.map((row) => row.threadId).slice(0, 2)).toEqual([
    "local:same",
    "remote:same",
  ]);
});

it("keeps a delegated agent's approval under its idle parent and preserves each scope", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const id = ThreadId.make("same");
  const parent = presentThreadShell(local, { ...v2ThreadShell, id }, "approval");
  const child = presentThreadShell(
    remote,
    {
      ...v2ThreadShell,
      id,
      delegatedFrom: { environmentId: local, threadId: id, title: parent.title },
    },
    "approval",
  );
  const reviewer = presentThreadShell(remote, {
    ...v2ThreadShell,
    id: ThreadId.make("reviewer"),
    lineage: { rootThreadId: id, parentThreadId: id, relationshipToParent: "subagent" },
  });
  const snapshot = buildNotchIslandSnapshot(
    [{ ...reviewer, hasPendingApprovals: true }, child, parent],
    [],
    { now: "2026-06-20T12:00:00.000Z", liveEnvironmentIds: new Set([local, remote]) },
  );
  expect(snapshot).toMatchObject({
    lead: "needs-you",
    count: 1,
    needsYou: 1,
    rows: [
      {
        threadId: "local:same",
        state: "idle",
        subagentState: "approval",
        subagents: [
          { threadId: "remote:same", depth: 1, state: "idle" },
          { threadId: "remote:reviewer", depth: 2, state: "approval" },
        ],
      },
    ],
  });
});

it("keeps settled families, cached hosts and quota stops out of the active rows and counts", () => {
  const local = EnvironmentId.make("local");
  const working = (id: string) =>
    presentThreadShell(local, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      status: "running",
      activityRunStatus: "running",
    });
  const failed = presentThreadShell(local, {
    ...v2ThreadShell,
    id: ThreadId.make("failure"),
    status: "failed",
    latestRunId: RunId.make("failed"),
  });
  const parent = { ...working("parent"), settledOverride: "settled" as const };
  const threads = [
    parent,
    {
      ...working("child"),
      delegatedFrom: { environmentId: local, threadId: parent.id, title: "Parent" },
    },
    { ...working("cached"), environmentId: EnvironmentId.make("offline") },
    { ...working("later"), snoozedUntil: "2026-06-21T12:00:00.000Z" },
    {
      ...failed,
      id: ThreadId.make("limit"),
      runtime: { ...failed.runtime!, lastErrorClass: "usage_limit" as const },
    },
    failed,
    working("current"),
  ];
  const snapshot = (now: string) =>
    buildNotchIslandSnapshot(threads, [], { now, liveEnvironmentIds: new Set([local]) });
  const current = snapshot("2026-06-20T12:00:00.000Z");
  expect(current).toMatchObject({ working: 1, failed: 1, lead: "working" });
  expect(current.rows.map((row) => row.threadId)).toEqual(["local:current", "local:failure"]);
  expect(snapshot("2026-06-21T12:00:00.000Z").working).toBe(2);
});

it("shows a tool target and reveals readable output without the transport payload", () => {
  const id = TurnItemId.make("search");
  const row = {
    position: 3,
    visibility: "local" as const,
    sourceItemId: id,
    sourceThreadId: v2ThreadShell.id,
    item: {
      id,
      threadId: v2ThreadShell.id,
      runId: RunId.make("run"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      type: "dynamic_tool" as const,
      toolName: "mcp__codex_apps__github__search_repositories",
      input: { query: "audio client", cursor: "private" },
      output: { content: [{ type: "text", text: "Found two repositories" }], requestId: "private" },
    },
  };
  expect(islandItems([row], new Set(), mSource, false)).toEqual([
    {
      id: "3",
      kind: "tool",
      icon: "books.vertical",
      text: "Search repositories · audio client",
      open: false,
    },
  ]);
  const running = { ...row, item: { ...row.item, status: "running" as const, completedAt: null } };
  expect(islandItems([running], new Set(), mSource, true)[0]?.shimmer).toBe(true);
  expect(islandItems([running], new Set(), mSource, false)[0]?.shimmer).toBeUndefined();
  expect(islandItems([row], new Set(["3"]), mSource, false).at(-1)).toEqual({
    id: "3-detail",
    kind: "detail",
    text: "Found two repositories",
  });
});
