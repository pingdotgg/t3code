import { ProviderInstanceId, type OrchestrationV2TurnItemStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { subagentMarkState } from "./threadSubagentsPanel.logic";

describe("subagentMarkState", () => {
  it.each([
    ["running", true],
    ["pending", true],
    ["waiting", true],
    ["idle", false],
    ["completed", false],
  ] satisfies ReadonlyArray<readonly [OrchestrationV2TurnItemStatus, boolean]>)(
    "with no shell, status %s pulses: %s",
    (status, pulse) => {
      expect(subagentMarkState(null, status).pulse).toBe(pulse);
    },
  );

  it("lets the shell win over the item status", () => {
    const idleShell = {
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
    } as const;
    expect(subagentMarkState(idleShell, "running").pulse).toBe(false);
  });
});
