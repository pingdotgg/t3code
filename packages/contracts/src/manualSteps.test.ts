import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { DetectedManualStepsResult } from "./manualSteps.ts";
import { OrchestratorMcpListScheduledTasksResult } from "./orchestratorMcp.ts";

const decodeManualSteps = Schema.decodeSync(DetectedManualStepsResult);
const decodeScheduledTasks = Schema.decodeSync(OrchestratorMcpListScheduledTasksResult);

const fromNewerServer = {
  since: "2026-12-07T13:00:00.000Z",
  latestAt: "2026-12-07T14:05:00.000Z",
  shortage: { kind: "swap-thrash", totalBytes: 24 * 1024 ** 3 },
  holder: { name: "fseventsd", pid: 282, bytes: 9907 * 1024 ** 2 },
};

it("a memory notice this client cannot read leaves the sign-ins beside it", () => {
  const decoded = decodeManualSteps({
    memoryStarvation: { ...fromNewerServer, machine: "Mac" },
    steps: [],
    checkedAt: "2026-12-07T14:06:00.000Z",
  });

  expect(decoded).toEqual({ steps: [], checkedAt: "2026-12-07T14:06:00.000Z" });
});

it("a memory notice an agent's client cannot read leaves the scheduled task list", () => {
  const decoded = decodeScheduledTasks({
    tasks: [],
    claimProtocol: 2,
    memoryStarvation: fromNewerServer,
  });

  expect(decoded).not.toHaveProperty("memoryStarvation");
});
