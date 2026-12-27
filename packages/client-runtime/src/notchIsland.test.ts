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
