import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OrchestrationV2AppThreadJson, OrchestrationV2ThreadShellJson } from "./orchestrationV2.ts";
import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);

describe("orchestrator MCP contracts", () => {
  it("preserves Unicode whitespace in thread import branch names", () => {
    const schema = Schema.Struct({
      branch: OrchestratorMcpThreadImportInput.fields.branch,
      bundle: OrchestratorMcpThreadImportInput.fields.bundle,
    });
    const request = {
      branch: "\u00a0topic\u00a0",
      bundle: {
        attachmentId: "bundle",
        branch: "\u00a0topic\u00a0",
        tip: "a".repeat(40),
        snapshot: "b".repeat(40),
      },
    };
    expect(Schema.encodeSync(schema)(request)).toEqual(request);
    expect(Schema.decodeSync(schema)(request)).toEqual(request);

    const unicodeWhitespaceOnly = { branch: "\u00a0" };
    expect(Schema.encodeSync(schema)(unicodeWhitespaceOnly)).toEqual(unicodeWhitespaceOnly);
    expect(Schema.decodeSync(schema)(unicodeWhitespaceOnly)).toEqual(unicodeWhitespaceOnly);
  });

  it("preserves literal edge whitespace in thread import worktree paths", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadImportInput);
    const encode = Schema.encodeSync(OrchestratorMcpThreadImportInput);
    const request = {
      source: { environmentId: "env1", threadId: "t1", handoffId: "h1" },
      projectId: "p1",
      title: "Test",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
      worktreePath: "/tmp/wt ",
      messages: [],
    };

    const decoded = decode(request);
    expect(decoded.worktreePath).toBe(request.worktreePath);
    expect(encode(decoded).worktreePath).toBe(request.worktreePath);
    const spacePrefixed = { ...request, worktreePath: " /tmp/wt" };
    expect(encode(decode(spacePrefixed)).worktreePath).toBe(spacePrefixed.worktreePath);
    expect(() => decode({ ...request, worktreePath: " \t" })).toThrow();
    expect(() => encode({ ...decoded, worktreePath: " \t" })).toThrow();

    for (const schema of [
      OrchestrationV2AppThreadJson.fields.worktreePath,
      OrchestrationV2ThreadShellJson.fields.worktreePath,
    ]) {
      expect(Schema.encodeSync(schema)(request.worktreePath)).toBe(request.worktreePath);
      expect(Schema.decodeSync(schema)(request.worktreePath)).toBe(request.worktreePath);
    }
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });
});
