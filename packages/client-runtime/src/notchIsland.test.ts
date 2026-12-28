import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { buildNotchIslandSnapshot } from "./notchIsland.ts";
import { presentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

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
