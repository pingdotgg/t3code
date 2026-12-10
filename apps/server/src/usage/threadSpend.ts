import type { OrchestrationV2ThreadSpendThread } from "@t3tools/contracts";
import {
  addLiveTurns,
  liveTurnsOf,
  sumThreadTotals,
  type LiveTokens,
} from "@t3tools/shared/threadSpend";

import type { ProjectionSubagentUsageTurns } from "../orchestration-v2/ProjectionStore.ts";

const NO_ESTIMATES: ReadonlyMap<string, LiveTokens> = new Map();

export function subagentThreadSpend(
  subagent: ProjectionSubagentUsageTurns,
): OrchestrationV2ThreadSpendThread {
  const turns = subagent.providerTurns;
  const totals = addLiveTurns(
    sumThreadTotals(turns, subagent.model),
    liveTurnsOf(turns),
    NO_ESTIMATES,
    subagent.model,
  );
  return {
    threadId: subagent.threadId,
    title: subagent.title,
    running: turns.some((turn) => turn.status === "pending" || turn.status === "running"),
    turns: totals.turns,
    partial: totals.partial,
    otherInputTokens: totals.otherInputTokens,
    otherOutputTokens: totals.otherOutputTokens,
    models: [...totals.byModel].map(([model, tokens]) => ({ model, ...tokens })),
  };
}
