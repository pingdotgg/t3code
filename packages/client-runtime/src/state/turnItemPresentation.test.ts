import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { providerFailureActions, workspacePreparationRetryRunIds } from "./turnItemPresentation.ts";

function command(input: string): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-08-03T00:00:00.000Z");
  return {
    id: TurnItemId.make("item-command"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: "Workspace ready",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input,
    output: "Workspace preparation completed.",
    exitCode: 0,
  };
}

function preparationFailure(
  status: OrchestrationV2TurnItem["status"],
  code: string | null = ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
): OrchestrationV2TurnItem {
  const {
    input: _input,
    output: _output,
    exitCode: _exitCode,
    ...base
  } = command("") as Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;
  return {
    ...base,
    id: TurnItemId.make("item-error"),
    status,
    title: "Workspace preparation failed",
    type: "error",
    failure: { class: "validation_error", message: "fetch failed", code, retryable: false },
  };
}

const worktree = { type: "worktree", baseRef: "main" } as const;
function run(
  status: OrchestrationV2Run["status"],
  workspacePreparation?: typeof worktree,
): Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation"> {
  return {
    id: RunId.make("run-1"),
    status,
    startedAt: null,
    ...(workspacePreparation === undefined ? {} : { workspacePreparation }),
  };
}

describe("workspacePreparationRetryRunIds", () => {
  it("offers a retry while the run still ends in its failed preparation", () => {
    const failure = [preparationFailure("failed")];
    expect([...workspacePreparationRetryRunIds([run("failed", worktree)], failure)]).toEqual([
      RunId.make("run-1"),
    ]);
    expect(workspacePreparationRetryRunIds([run("preparing", worktree)], failure).size).toBe(0);
    expect(workspacePreparationRetryRunIds([run("failed")], failure).size).toBe(0);
    expect(
      workspacePreparationRetryRunIds(
        [run("failed", worktree)],
        [preparationFailure("failed", "provider_crashed")],
      ).size,
    ).toBe(0);
  });
});

describe("providerFailureActions", () => {
  const failure = (
    overrides: Partial<Parameters<typeof providerFailureActions>[0]>,
  ): Parameters<typeof providerFailureActions>[0] => ({
    class: "provider_error",
    message: "Codex stopped.",
    code: null,
    retryable: null,
    ...overrides,
  });

  it("leads a usage limit with switching model and keeps retry second", () => {
    expect(providerFailureActions(failure({ class: "usage_limit" }))).toEqual([
      "switch_model",
      "retry",
    ]);
  });

  it("sends sign-in and setup failures to Settings", () => {
    expect(
      providerFailureActions(failure({ class: "permission_error", code: "authentication_failed" })),
    ).toEqual(["open_settings", "retry"]);
    expect(
      providerFailureActions(failure({ code: "workspace_missing", retryable: false })),
    ).toEqual(["open_settings"]);
  });

  it("offers retry unless the provider said retrying cannot help", () => {
    expect(providerFailureActions(failure({}))).toEqual(["retry"]);
    expect(
      providerFailureActions(failure({ code: "attachment_unsupported", retryable: false })),
    ).toEqual([]);
  });
});
