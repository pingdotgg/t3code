import {
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadStructureTurnItem } from "./models.ts";
import { derivePendingThreadRequests } from "./threadRequests.ts";

const at = DateTime.makeUnsafe("2026-12-07T21:45:00.000Z");
const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const turn1 = ProviderTurnId.make("turn-1");
const turn2 = ProviderTurnId.make("turn-2");

function makeCommandRequest(
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make("req-1"),
    nodeId: NodeId.make("node-1"),
    providerTurnId: turn1,
    nativeRequestRef: {
      driver: ProviderDriverKind.make("antigravity"),
      nativeId: "tool-1",
      strength: "weak",
    },
    kind: "command",
    status: "pending",
    responseCapability: {
      type: "live",
      providerSessionId: ProviderSessionId.make("session-1"),
    },
    createdAt: at,
    resolvedAt: null,
    ...overrides,
  };
}

function makeApprovalItem(
  overrides: Partial<Extract<ThreadStructureTurnItem, { readonly type: "approval_request" }>> = {},
): Extract<ThreadStructureTurnItem, { readonly type: "approval_request" }> {
  return {
    id: TurnItemId.make("approval-1"),
    threadId,
    runId,
    nodeId: NodeId.make("node-1"),
    providerThreadId,
    providerTurnId: turn1,
    nativeItemRef: {
      driver: ProviderDriverKind.make("antigravity"),
      nativeId: "tool-1",
      strength: "weak",
    },
    parentItemId: null,
    ordinal: 2,
    status: "waiting",
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "approval_request",
    requestId: RuntimeRequestId.make("req-1"),
    requestKind: "command",
    prompt: "Ran command",
    ...overrides,
  };
}

function makeCommandItem(
  overrides: Partial<Extract<ThreadStructureTurnItem, { readonly type: "command_execution" }>> = {},
): Extract<ThreadStructureTurnItem, { readonly type: "command_execution" }> {
  return {
    id: TurnItemId.make("cmd-1"),
    threadId,
    runId,
    nodeId: NodeId.make("node-cmd-1"),
    providerThreadId,
    providerTurnId: turn1,
    nativeItemRef: {
      driver: ProviderDriverKind.make("antigravity"),
      nativeId: "tool-1",
      strength: "weak",
    },
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: "Push main to origin",
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "command_execution",
    input: "git push origin main",
    ...overrides,
  };
}

describe("Halo pending approval command detail resolution", () => {
  it("recovers the real command from the matching command_execution item when prompt is generic", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest()],
      turnItems: [makeCommandItem(), makeApprovalItem({ prompt: "Ran command" })],
    });

    expect(result.approvals[0]?.detail).toBe("git push origin main");
  });

  it("preserves non-generic approval prompts verbatim including trailing control characters", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest()],
      turnItems: [makeCommandItem(), makeApprovalItem({ prompt: "git status\r" })],
    });

    expect(result.approvals[0]?.detail).toBe("git status\r");
  });

  it("falls back to an active command_execution in the same turn when nativeRequestRef is absent", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest({ nativeRequestRef: null })],
      turnItems: [
        makeCommandItem({
          id: TurnItemId.make("cmd-old"),
          providerTurnId: turn2,
          status: "running",
          input: "echo wrong-turn",
        }),
        makeCommandItem({
          id: TurnItemId.make("cmd-done"),
          status: "completed",
          input: "git status",
        }),
        makeCommandItem({
          id: TurnItemId.make("cmd-active"),
          status: "waiting",
          nativeItemRef: null,
          input: "git commit -m 'fix'",
        }),
        makeApprovalItem({ nativeItemRef: null, prompt: "Run command" }),
      ],
    });

    expect(result.approvals[0]?.detail).toBe("git commit -m 'fix'");
  });

  it("does not borrow a completed command from another turn when no active match exists", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest({ nativeRequestRef: null })],
      turnItems: [
        makeCommandItem({
          providerTurnId: turn2,
          status: "running",
          input: "echo other-turn",
        }),
        makeCommandItem({
          status: "completed",
          input: "git status",
        }),
        makeApprovalItem({ nativeItemRef: null, prompt: "Ran command" }),
      ],
    });

    expect(result.approvals[0]?.detail).toBe("Ran command");
  });

  it("leaves non-command approval prompts untouched", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest({ kind: "file-change" })],
      turnItems: [
        makeCommandItem(),
        makeApprovalItem({ requestKind: "file-change", prompt: "Edit src/index.ts" }),
      ],
    });

    expect(result.approvals[0]?.detail).toBe("Edit src/index.ts");
  });

  it("refuses to guess when multiple active commands run in the same turn without native ids", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest({ nativeRequestRef: null })],
      turnItems: [
        makeCommandItem({
          id: TurnItemId.make("cmd-a"),
          status: "running",
          nativeItemRef: null,
          input: "git status",
        }),
        makeCommandItem({
          id: TurnItemId.make("cmd-b"),
          status: "waiting",
          nativeItemRef: null,
          input: "git push origin main",
        }),
        makeApprovalItem({ nativeItemRef: null, prompt: "Ran command" }),
      ],
    });

    expect(result.approvals[0]?.detail).toBe("Ran command");
  });

  it("requires a matching providerTurnId or runId before matching weak native refs", () => {
    const result = derivePendingThreadRequests({
      runtimeRequests: [makeCommandRequest({ providerTurnId: null })],
      turnItems: [
        makeCommandItem({
          runId: RunId.make("run-2"),
          providerTurnId: turn2,
          input: "rm -rf /tmp/other",
        }),
        makeApprovalItem({ runId: null, providerTurnId: null, prompt: "Ran command" }),
      ],
    });

    expect(result.approvals[0]?.detail).toBe("Ran command");
  });
});
