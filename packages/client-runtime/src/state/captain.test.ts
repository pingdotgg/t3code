import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { listedCaptainRows } from "./captain.ts";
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

it("lists a captain's threads, and only those of their subagents that work or need the user", () => {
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
  const listed = listedCaptainRows(rows, [asking], environmentId);
  expect(listed.map((row) => row.childThreadId).sort()).toEqual([
    "asked",
    "asked-asking",
    "busy",
    "busy-live",
    "idle",
  ]);
});
