import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  resolvePanelSubagentFallbackTarget,
  resolveSubagentThreadFallbackRun,
} from "./threadSubagentsPanel.logic";

const childThreadId = ThreadId.make("thread:child");
const latestRunId = RunId.make("run:latest");

const baseAppOwnedShell = {
  lineage: {
    parentThreadId: ThreadId.make("thread:parent"),
    rootThreadId: ThreadId.make("thread:parent"),
    relationshipToParent: "subagent" as const,
    sideChat: false,
  },
  creationSource: "mcp" as const,
  status: "interrupted" as const,
  lastErrorClass: null,
  latestRunId,
  activeRunId: null,
  pendingRuntimeRequest: null,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  archivedAt: null,
  deletedAt: null,
};

describe("subagent fallback continuation resolution", () => {
  it("allows fallback continuation for interrupted or usage-limited app-owned subagents", () => {
    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "app_owned" },
        childThreadId,
        childThread: baseAppOwnedShell,
        status: "interrupted",
        active: false,
        canOperate: true,
      }),
    ).toEqual({
      threadId: childThreadId,
      runId: latestRunId,
      runtimeMode: "full-access",
      interactionMode: "default",
      reason: "interrupted",
    });

    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "app_owned" },
        childThreadId,
        childThread: {
          ...baseAppOwnedShell,
          status: "failed",
          lastErrorClass: "usage_limit",
        },
        status: "failed",
        active: false,
        canOperate: true,
      }),
    ).toMatchObject({
      threadId: childThreadId,
      runId: latestRunId,
      reason: "usage_limit",
    });
  });

  it("never offers fallback continuation for provider-native, threadless, active, or non-limit failures", () => {
    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "provider_native" },
        childThreadId: null,
        childThread: null,
        status: "interrupted",
        active: false,
        canOperate: true,
      }),
    ).toBeNull();

    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "provider_native" },
        childThreadId,
        childThread: { ...baseAppOwnedShell, creationSource: "provider" },
        status: "interrupted",
        active: false,
        canOperate: true,
      }),
    ).toBeNull();

    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "app_owned" },
        childThreadId,
        childThread: { ...baseAppOwnedShell, status: "failed", lastErrorClass: "provider_error" },
        status: "failed",
        active: false,
        canOperate: true,
      }),
    ).toBeNull();

    expect(
      resolvePanelSubagentFallbackTarget({
        subagent: { origin: "app_owned" },
        childThreadId,
        childThread: baseAppOwnedShell,
        status: "interrupted",
        active: false,
        canOperate: false,
      }),
    ).toBeNull();
  });

  it("resolves detail-view fallback run strictly for app-owned subagents", () => {
    const projection = {
      runs: [
        { id: RunId.make("run:1"), ordinal: 1, status: "completed" as const },
        { id: latestRunId, ordinal: 2, status: "failed" as const },
      ],
      runtimeRequests: [],
    } as never;

    expect(
      resolveSubagentThreadFallbackRun({
        sideThreadKind: "subagent",
        projection,
        runtime: { activeRunId: null, lastErrorClass: "usage_limit" },
      }),
    ).toEqual({ runId: latestRunId, reason: "usage_limit" });

    expect(
      resolveSubagentThreadFallbackRun({
        sideThreadKind: "provider-subagent",
        projection,
        runtime: { activeRunId: null, lastErrorClass: "usage_limit" },
      }),
    ).toBeNull();

    expect(
      resolveSubagentThreadFallbackRun({
        sideThreadKind: null,
        projection,
        runtime: { activeRunId: null, lastErrorClass: "usage_limit" },
      }),
    ).toBeNull();
  });
});
