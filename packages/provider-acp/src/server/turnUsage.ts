import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";

/** A prompt-steered turn spans several prompts, each reporting its own usage. */
export function addAcpUsage(
  total: EffectAcpSchema.Usage | undefined,
  usage: EffectAcpSchema.Usage,
): EffectAcpSchema.Usage {
  if (total === undefined) return usage;
  const optional = (left: number | null | undefined, right: number | null | undefined) =>
    left == null && right == null ? {} : { value: (left ?? 0) + (right ?? 0) };
  const thought = optional(total.thoughtTokens, usage.thoughtTokens);
  const cachedRead = optional(total.cachedReadTokens, usage.cachedReadTokens);
  const cachedWrite = optional(total.cachedWriteTokens, usage.cachedWriteTokens);
  // The sums no longer tell what each prompt left out, so it is added first.
  const before = inclusiveTotals(total);
  const added = inclusiveTotals(usage);
  const inputTokens = before.inputTokens + added.inputTokens;
  const outputTokens = before.outputTokens + added.outputTokens;
  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    ...("value" in thought ? { thoughtTokens: thought.value } : {}),
    ...("value" in cachedRead ? { cachedReadTokens: cachedRead.value } : {}),
    ...("value" in cachedWrite ? { cachedWriteTokens: cachedWrite.value } : {}),
  };
}

/** Input and output counts that include their cached and thought tokens. */
function inclusiveTotals(usage: EffectAcpSchema.Usage) {
  // ACP leaves open whether input includes cached tokens and output includes thoughts;
  // `totalTokens`, the sum of every type, tells.
  const cacheTokens = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
  const thoughtTokens = usage.thoughtTokens ?? 0;
  const countedSeparately = usage.totalTokens - usage.inputTokens - usage.outputTokens;
  const bothOmitted = countedSeparately === cacheTokens + thoughtTokens;
  // Whatever the total says, a part larger than the whole was left out of it.
  const cacheOmitted =
    bothOmitted || countedSeparately === cacheTokens || cacheTokens > usage.inputTokens;
  const thoughtsOmitted =
    bothOmitted ||
    (countedSeparately === thoughtTokens && countedSeparately !== cacheTokens) ||
    thoughtTokens > usage.outputTokens;
  return {
    inputTokens: usage.inputTokens + (cacheOmitted ? cacheTokens : 0),
    outputTokens: usage.outputTokens + (thoughtsOmitted ? thoughtTokens : 0),
  };
}

/**
 * Maps one per-turn `PromptResponse.usage` sample directly onto `TurnTokenUsage`:
 * the response's counters already cover exactly this prompt.
 */
export function acpPerTurnPromptUsage(
  usage: EffectAcpSchema.Usage | null | undefined,
  hasSubagents: boolean,
  terminalStatus: OrchestrationV2ProviderTurn["status"],
  partial = false,
): TurnTokenUsage {
  if (usage == null) {
    return { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents };
  }
  return {
    usageScope: "main_agent",
    usageStatus: terminalStatus === "completed" && !partial ? "complete" : "partial",
    hasSubagents,
    ...inclusiveTotals(usage),
    ...(usage.cachedReadTokens == null ? {} : { cachedInputTokens: usage.cachedReadTokens }),
    ...(usage.cachedWriteTokens == null ? {} : { cacheCreationTokens: usage.cachedWriteTokens }),
    ...(usage.thoughtTokens == null ? {} : { reasoningTokens: usage.thoughtTokens }),
  };
}

type UsageUpdate = Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "usage_update" }>;

interface SessionCost {
  /** Undefined until something tells what the session had cost before. */
  total: number | undefined;
  /** The total at which the running turn, or else the next one, starts counting. */
  baseline: number | undefined;
  inTurn: boolean;
  reportedInTurn: boolean;
  /** The last turn had tokens but no known cost, so its cost is estimated from them. */
  lastTurnEstimated: boolean;
}

/** Splits the running USD cost an ACP session reports in `usage_update` into what each turn added. */
export function makeAcpSessionCosts() {
  const sessions = new Map<string, SessionCost>();
  const startSession = (sessionId: string, total: number | undefined) => {
    const session: SessionCost = {
      total,
      baseline: total,
      inTurn: false,
      reportedInTurn: false,
      lastTurnEstimated: false,
    };
    sessions.set(sessionId, session);
    return session;
  };
  return {
    startNewSession: (sessionId: string) => {
      startSession(sessionId, 0);
    },
    report: (sessionId: string, cost: UsageUpdate["cost"]) => {
      if (cost?.currency.trim().toUpperCase() !== "USD" || cost.amount < 0) return;
      const session = sessions.get(sessionId) ?? startSession(sessionId, undefined);
      if (session.inTurn) {
        const { total, baseline } = session;
        const agentRestartedCount = total !== undefined && cost.amount < total;
        if (agentRestartedCount && baseline !== undefined) session.baseline = baseline - total;
      } else if (session.lastTurnEstimated) {
        session.baseline = cost.amount;
      }
      session.total = cost.amount;
      session.reportedInTurn = session.inTurn;
    },
    /** `savedTotal` is the thread's saved starting total, for a session this process has not run. */
    startTurn: (sessionId: string, savedTotal: number | undefined) => {
      const session = sessions.get(sessionId) ?? startSession(sessionId, savedTotal);
      session.inTurn = true;
      session.reportedInTurn = false;
      session.baseline ??= savedTotal ?? session.total;
      session.total ??= session.baseline;
      if (session.baseline === undefined || session.total === undefined) return;
      // A higher total is a cost reported after the last turn settled. From a lower one, the agent
      // restarted its count or resumed an older state.
      session.baseline = Math.min(session.baseline, session.total);
    },
    /** Returns what the turn cost, or undefined when that is unknown. */
    settleTurn: (sessionId: string, hasTokens: boolean) => {
      const session = sessions.get(sessionId);
      if (session === undefined) return undefined;
      const { total, baseline } = session;
      const added = total === undefined || baseline === undefined ? undefined : total - baseline;
      // Agents repeat the total for a model whose price they do not know. Without a report, an agent
      // that has reported a cost before may still send this turn's.
      const unknown = added === 0 && (session.reportedInTurn || total === 0);
      const turnCost = unknown ? undefined : added;
      session.inTurn = false;
      session.baseline = total;
      session.lastTurnEstimated = hasTokens && turnCost === undefined;
      return turnCost;
    },
    /** What to save with the provider thread, so that a reopened session goes on from there. */
    savedMetadata: (sessionId: string) => {
      const session = sessions.get(sessionId);
      return session === undefined || session.inTurn || session.baseline === undefined
        ? {}
        : { sessionCostUsd: session.baseline };
    },
  };
}
