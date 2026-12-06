import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { agentActivityGroup, agentActivityStatus } from "./agent-activity-model";

const idle = {
  latestRun: null,
  runtime: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
};

function run(
  status: NonNullable<Parameters<typeof agentActivityStatus>[0]["latestRun"]>["status"],
) {
  return {
    runId: RunId.make("run-1"),
    status,
    requestedAt: null,
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  };
}

describe("agent activity", () => {
  it("puts requests ahead of the currently reported run status", () => {
    const thread = { ...idle, latestRun: run("running"), hasPendingUserInput: true };
    expect(agentActivityStatus(thread, true)).toBe("input");
    expect(agentActivityStatus({ ...thread, hasPendingApprovals: true }, true)).toBe("approval");
    expect(agentActivityGroup("approval")).toBe("attention");
  });

  it("keeps subagent approvals distinct from requests for input", () => {
    expect(agentActivityStatus({ ...idle, pendingSubagentRequest: "approval" }, true)).toBe(
      "approval",
    );
    expect(agentActivityStatus({ ...idle, pendingSubagentRequest: "user_input" }, true)).toBe(
      "input",
    );
  });

  it("marks cached active work as disconnected and keeps recorded outcomes", () => {
    expect(agentActivityStatus({ ...idle, latestRun: run("queued") }, false)).toBe("disconnected");
    expect(agentActivityStatus({ ...idle, latestRun: run("completed") }, false)).toBe("completed");
    expect(agentActivityStatus(idle, true)).toBeNull();
  });

  it("distinguishes queued work, running work, and an interrupted run", () => {
    expect(agentActivityStatus({ ...idle, latestRun: run("queued") }, true)).toBe("queued");
    expect(agentActivityStatus({ ...idle, latestRun: run("running") }, true)).toBe("running");
    expect(agentActivityStatus({ ...idle, latestRun: run("cancelled") }, true)).toBe("interrupted");
  });
});
