import { describe, expect, it } from "vite-plus/test";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { type OrchestrationV2SubagentWorkflow } from "@t3tools/contracts";
import { subagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import * as DateTime from "effect/DateTime";

import { resolveSubagentRowPresentation, workflowRail } from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("keeps a pending remote launch visible without opening a nonexistent thread", () => {
    const pending = {
      title: null,
      prompt: "Audit the timestamps",
      status: "running" as const,
      result: null,
      childThreadId: null,
      remoteChild: { environmentId: "environment-box" as never, label: "Box" },
    };
    expect(resolveSubagentRowPresentation(pending, true)).toMatchObject({
      runsOn: "Box",
      statusLabel: "Launching",
      canOpenThread: false,
    });
    expect(
      subagentThreadTarget(
        pending,
        "environment-here" as never,
        () => ({ connected: true }),
        () => true,
      ),
    ).toBeNull();
    const launchError = "Launch unconfirmed; work may still be running on Box.";
    expect(
      resolveSubagentRowPresentation(
        {
          ...pending,
          status: "cancelled",
          result: "Cancelled.",
          remoteChild: { ...pending.remoteChild, launchError },
        },
        true,
      ),
    ).toMatchObject({ statusLabel: "Cancelled", detail: launchError, canOpenThread: false });
  });

  it("leads with the result once the agent has settled", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "completed",
      progress: "Reading files",
      result: "Found two\n  problems",
    });

    expect(row.detail).toBe("Found two problems");
    expect(row.tone).toBe("completed");
    expect(row.statusLabel).toBe("Completed");
  });
});

type WorkflowAgent = OrchestrationV2SubagentWorkflow["agents"][number];

const workflowRailOf = (
  agents: ReadonlyArray<WorkflowAgent>,
  status: "running" | "completed" = "running",
) =>
  workflowRail(
    deriveWorkflowGroups(
      projectedSubagentsToRuntime([
        {
          id: "workflow",
          title: "Mobile Stop review",
          prompt: "",
          model: null,
          status,
          result: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:00:05.000Z"),
          workflow: {
            phases: [
              { index: 0, title: "Inspect" },
              { index: 1, title: "Verify" },
              { index: 2, title: "Report" },
            ],
            agents,
          },
        },
      ]),
    )[0]!,
  );

const agent = (
  index: number,
  phaseIndex: number | undefined,
  state: WorkflowAgent["state"],
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent => ({
  index,
  label: `agent ${index}`,
  state,
  ...(phaseIndex === undefined ? {} : { phaseIndex }),
  ...overrides,
});

describe("workflowRail", () => {
  it("keeps declared phases without agents and gives unphased agents a stop", () => {
    const rail = workflowRailOf([
      agent(1, 0, "completed"),
      agent(2, 1, "running"),
      agent(3, undefined, "queued"),
    ]);

    expect(rail.map((item) => [item.title, item.tone, item.members.length])).toEqual([
      ["Inspect", "completed", 1],
      ["Verify", "working", 1],
      ["Report", "queued", 0],
      ["Other", "queued", 1],
    ]);
  });
});
