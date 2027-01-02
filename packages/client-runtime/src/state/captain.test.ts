import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { groupCaptainThreads } from "./captain.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { deriveThreadSubagentsOverview } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("local");
const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

const shell = (id: string, parent: string, status: "completed" | "failed" | "running") =>
  ({
    id: ThreadId.make(id),
    title: id,
    status,
    activityRunStatus: status === "running" ? status : null,
    lineage: {
      rootThreadId: ThreadId.make("captain"),
      parentThreadId: ThreadId.make(parent),
      relationshipToParent: "subagent",
    },
    createdAt: at,
    updatedAt: at,
  }) as unknown as OrchestrationV2ThreadShell;

it("keeps a thread's own subagents under it, and only those that work or need the user", () => {
  const { rows } = deriveThreadSubagentsOverview({
    currentThreadId: ThreadId.make("captain"),
    projection: null,
    shells: [
      shell("idle", "captain", "completed"),
      shell("idle-old", "idle", "failed"),
      shell("busy", "captain", "completed"),
      shell("busy-old", "busy", "completed"),
      shell("busy-live", "busy", "running"),
      shell("asked", "captain", "completed"),
      shell("asked-asking", "asked", "completed"),
    ],
  });
  const asking = { environmentId, id: ThreadId.make("asked-asking") } as EnvironmentThreadShell;
  const groups = groupCaptainThreads(rows, [asking], environmentId);
  const shown = [...groups].flatMap(([group, threads]) =>
    threads.map((entries) => [
      group,
      entries.map((entry) => [entry.row.childThreadId, entry.group]),
    ]),
  );
  expect(shown).toEqual([
    [
      "needsYou",
      [
        ["asked", "done"],
        ["asked-asking", "needsYou"],
      ],
    ],
    [
      "working",
      [
        ["busy", "done"],
        ["busy-live", "working"],
      ],
    ],
    ["done", [["idle", "done"]]],
  ]);
});
