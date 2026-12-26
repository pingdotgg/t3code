import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { workspacePreparationRecoveries } from "./turnItemPresentation.ts";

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

describe("workspacePreparationRecoveries", () => {
  const runId = RunId.make("run-1");
  const recoveries = (...input: Parameters<typeof workspacePreparationRecoveries>) => [
    ...workspacePreparationRecoveries(...input),
  ];

  it("offers what the server accepts for a run that ends in its failed preparation", () => {
    const failure = [preparationFailure("failed")];
    expect(recoveries([run("failed", worktree)], failure, null)).toEqual([
      [runId, "retry_or_work_locally"],
    ]);
    expect(recoveries([run("failed", worktree)], failure, "/worktree")).toEqual([[runId, "retry"]]);
    expect(recoveries([run("preparing", worktree)], failure, null)).toEqual([]);
    expect(recoveries([run("failed")], failure, null)).toEqual([]);
    expect(
      recoveries(
        [run("failed", worktree)],
        [preparationFailure("failed", "provider_crashed")],
        null,
      ),
    ).toEqual([]);
  });

  it("[#46321] recovers a stopped worktree setup after its step was deleted", () => {
    const step = { ...command("Preparing workspace"), status: "interrupted" as const };
    expect(recoveries([run("interrupted", worktree)], [step], null)).toEqual([
      [runId, "retry_or_work_locally"],
    ]);
    expect(recoveries([run("interrupted", worktree)], [], null)).toEqual([[runId, "pruned"]]);
    // With a worktree bound, only the interrupted step says that setup did not finish.
    expect(recoveries([run("interrupted", worktree)], [], "/worktree")).toEqual([]);
    expect(recoveries([run("interrupted", worktree)], [step], "/worktree")).toEqual([
      [runId, "retry"],
    ]);
    expect(
      recoveries(
        [{ ...run("interrupted", worktree), startedAt: DateTime.makeUnsafe(0) }],
        [],
        null,
      ),
    ).toEqual([]);
  });
});
