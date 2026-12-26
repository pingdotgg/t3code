import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { workspacePreparationActions } from "./turnItemPresentation.ts";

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

describe("workspacePreparationActions", () => {
  it("offers what the server accepts for a run that ends in its failed preparation", () => {
    const runId = RunId.make("run-1");
    const actions = (
      runs: ReadonlyArray<ReturnType<typeof run>>,
      code?: string,
      worktreePath: string | null = null,
    ) =>
      workspacePreparationActions({
        runs,
        turnItems: [preparationFailure("failed", code)],
        thread: { worktreePath },
      });
    expect(actions([run("failed", worktree)])).toEqual({
      retryRunIds: [runId],
      workLocallyRunId: runId,
    });
    expect(actions([run("failed", worktree)], undefined, "/worktree")).toEqual({
      retryRunIds: [runId],
      workLocallyRunId: null,
    });
    expect(actions([run("preparing", worktree)])).toEqual({
      retryRunIds: [],
      workLocallyRunId: runId,
    });
    const none = { retryRunIds: [], workLocallyRunId: null };
    expect(actions([run("failed")])).toEqual(none);
    expect(actions([run("failed", worktree)], "provider_crashed")).toEqual(none);
  });
});
