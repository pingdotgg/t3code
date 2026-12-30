import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { selectPendingHandoffSource } from "./threadSelections";

it("keeps a scheduled run's message when an older run's update arrives last", () => {
  const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
  const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  const run = { status: "completed", contextHandoffId: null, freshContext: false };
  const structure = {
    runs: [
      {
        ...run,
        id: "scheduled",
        ordinal: 2,
        status: "starting",
        startedAt: null,
        freshContext: true,
        modelSelection: claude,
      },
      {
        ...run,
        id: "older",
        ordinal: 1,
        startedAt: "2026-10-11T00:00:00Z",
        modelSelection: codex,
      },
    ],
    visibleTurnItems: [
      { item: { type: "user_message", runId: "older" } },
      { item: { type: "user_message", runId: "scheduled", scheduledTaskId: "task" } },
    ],
  } as unknown as ThreadStructure;

  // Without that message the scheduled run reads as `/clear`, which hands nothing off.
  expect(resolvePendingHandoff(selectPendingHandoffSource(structure), claude, [])?.from).toEqual([
    codex,
  ]);
});
