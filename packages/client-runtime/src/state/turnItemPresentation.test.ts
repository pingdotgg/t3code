import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ProviderDriverKind,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  turnItemIsWorkspacePreparation,
  workspacePreparationRetryRunIds,
} from "./turnItemPresentation.ts";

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

describe("turnItemIsWorkspacePreparation", () => {
  it("hides a preparation failure only once a retry cancelled it", () => {
    expect(turnItemIsWorkspacePreparation(preparationFailure("failed"))).toBe(false);
    expect(turnItemIsWorkspacePreparation(preparationFailure("cancelled"))).toBe(true);
    expect(turnItemIsWorkspacePreparation(preparationFailure("cancelled", null))).toBe(false);
  });

  it("distinguishes synthetic workspace preparation from provider commands", () => {
    const providerTurnId = ProviderTurnId.make("provider-turn");
    const nativeItemRef = {
      driver: ProviderDriverKind.make("replay"),
      nativeId: "cmd",
      strength: "strong",
    } as const;
    const providerCommand = {
      ...command("Preparing workspace"),
      providerTurnId,
      nativeItemRef,
      output: "hello",
    };

    expect(turnItemIsWorkspacePreparation(command("Preparing workspace"))).toBe(true);
    expect(turnItemIsWorkspacePreparation(providerCommand)).toBe(false);
    expect(turnItemIsWorkspacePreparation({ ...providerCommand, nativeItemRef: null })).toBe(false);
    expect(turnItemIsWorkspacePreparation({ ...providerCommand, providerTurnId: null })).toBe(
      false,
    );
    expect(
      turnItemIsWorkspacePreparation({
        ...command("Preparing other"),
        providerTurnId,
        nativeItemRef,
      }),
    ).toBe(false);
  });
});

describe("workspacePreparationRetryRunIds", () => {
  it("offers a retry for an interrupted checkout before the provider starts", () => {
    const stopped = run("interrupted", worktree);
    const interrupted = { ...command("Preparing workspace"), status: "interrupted" as const };
    expect([...workspacePreparationRetryRunIds([stopped], [interrupted])]).toEqual([stopped.id]);
    expect(
      workspacePreparationRetryRunIds(
        [{ ...stopped, startedAt: DateTime.makeUnsafe("2026-08-03T00:00:00.000Z") }],
        [interrupted],
      ).size,
    ).toBe(0);
    expect(workspacePreparationRetryRunIds([stopped], [command("Preparing workspace")]).size).toBe(
      0,
    );
  });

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
