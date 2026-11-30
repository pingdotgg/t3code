import {
  EnvironmentId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type EnvironmentThreadShell, resolveRemoteSubagentLiveStatus } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const remoteThreadId = ThreadId.make("remote-child-v2");

const remoteChild = {
  environmentId: remoteEnvironmentId,
  threadId: remoteThreadId,
  label: "Remote machine",
  runId: RunId.make("task-run"),
};

const liveTask = { completedAt: null, remoteChild };
const completedTask = { completedAt: v2Now, remoteChild };

function childShell(
  source: Partial<OrchestrationV2ThreadShell>,
  flags: Partial<
    Pick<
      EnvironmentThreadShell,
      "connectionPhase" | "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
    >
  > = {},
) {
  return {
    connectionPhase: "connected" as const,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    ...flags,
    source: { ...v2ThreadShell, ...source },
  };
}

describe("resolveRemoteSubagentLiveStatus", () => {
  it("returns null without a child shell", () => {
    expect(resolveRemoteSubagentLiveStatus(liveTask, null)).toBe(null);
  });

  it("returns null while the child environment is reconnecting", () => {
    const child = childShell(
      { latestRunId: remoteChild.runId, status: "running" },
      { connectionPhase: "reconnecting" },
    );
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe(null);
  });

  it("prefers approval over live work and pending input", () => {
    const child = childShell(
      { latestRunId: remoteChild.runId, status: "running" },
      { hasPendingApprovals: true, hasPendingUserInput: true },
    );
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe("approval");
  });

  it("reports a delegated question as input", () => {
    const child = childShell(
      { latestRunId: remoteChild.runId, status: "running" },
      { pendingSubagentRequest: "user_input" },
    );
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe("input");
  });

  it("reports a running child parked on a thread wait as waiting", () => {
    const child = childShell({
      latestRunId: remoteChild.runId,
      status: "running",
      blockedOnThreadWait: true,
    });
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe("waiting");
  });

  it("keeps the child's starting status", () => {
    const child = childShell({ latestRunId: remoteChild.runId, status: "starting" });
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe("starting");
  });

  it("reports a working child as running", () => {
    const child = childShell({ latestRunId: remoteChild.runId, status: "running" });
    expect(resolveRemoteSubagentLiveStatus(liveTask, child)).toBe("running");
  });

  it("reads the terminal status of a later run on the child", () => {
    const child = childShell({ latestRunId: RunId.make("later-run"), status: "failed" });
    expect(resolveRemoteSubagentLiveStatus(completedTask, child)).toBe("failed");
  });

  it("keeps the task status while the child still shows the task's own run", () => {
    const child = childShell({ latestRunId: remoteChild.runId, status: "completed" });
    expect(resolveRemoteSubagentLiveStatus(completedTask, child)).toBe(null);
  });
});
