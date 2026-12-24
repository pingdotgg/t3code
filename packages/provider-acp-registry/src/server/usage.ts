import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageIdentity,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { AcpRegistrySettings } from "../settings.ts";

export class AcpUsageHistoryReadError extends Schema.TaggedError<AcpUsageHistoryReadError>()(
  "AcpUsageHistoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the ACP turns recorded in T3 Code.";
  }
}

export interface AcpUsageTurn {
  readonly instanceId: ProviderInstanceId;
  readonly providerTurnId: string;
  /** The agent's own session ID, which its own history also uses. */
  readonly nativeSessionId: string;
  readonly completedAtMs: number;
  readonly model: string;
  readonly usage: TurnTokenUsage;
}

export class AcpUsageHistory extends Context.Service<
  AcpUsageHistory,
  {
    readonly sourcePath: string;
    readonly readTurns: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly sinceMs: number;
    }) => Effect.Effect<ReadonlyArray<AcpUsageTurn>, AcpUsageHistoryReadError>;
  }
>()("@t3tools/provider-acp-registry/server/usage/AcpUsageHistory") {}

function toUsageRecord(turn: AcpUsageTurn, agent: string): UsageRecord | undefined {
  const { usage } = turn;
  const cachedInputTokens = tokenCount(usage.cachedInputTokens);
  const cacheCreationTokens = tokenCount(usage.cacheCreationTokens);
  const totals = {
    uncachedInputTokens: tokenCount(
      tokenCount(usage.inputTokens) - cachedInputTokens - cacheCreationTokens,
    ),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: tokenCount(usage.outputTokens),
    reasoningTokens: tokenCount(usage.reasoningTokens),
  };
  if (totalTokens(totals) === 0 && !usage.reportedCostUsd) return undefined;
  return {
    provider: "acp",
    agent,
    timestampMs: turn.completedAtMs,
    model: turn.model,
    sessionId: turn.nativeSessionId,
    totals,
    reportedCostUsd: usage.reportedCostUsd ?? null,
    speed: "standard",
    unknownModelCalls: true,
    dedupeKey: turn.providerTurnId,
  };
}

const agentLabel = ({
  displayName,
  config,
  instanceId,
}: ProviderUsageIdentity<AcpRegistrySettings>) =>
  displayName || (config?.source === "registry" && config.agentId) || instanceId;

export const acpUsageReader: ProviderUsageReader<AcpRegistrySettings, AcpUsageHistory> = {
  kind: "scan",
  provider: "acp",
  // Codex or Claude Code over ACP also write their own history.
  yieldsToOtherReaders: true,
  cacheKey: agentLabel,
  scan: Effect.fn("acpUsageReader.scan")(function* ({ instances, windowStartMs }) {
    if (instances.length === 0) return [];
    const { sourcePath, readTurns } = yield* AcpUsageHistory;
    return yield* readTurns({
      instanceIds: instances.map(({ instanceId }) => instanceId),
      sinceMs: windowStartMs,
    }).pipe(
      Effect.map((turns) => {
        const turnsByInstance = Map.groupBy(turns, ({ instanceId }) => instanceId);
        const records = instances.flatMap((instance) =>
          (turnsByInstance.get(instance.instanceId) ?? []).flatMap(
            (turn) => toUsageRecord(turn, agentLabel(instance)) ?? [],
          ),
        );
        return [{ dir: sourcePath, files: [{ path: sourcePath, records }] }];
      }),
      Effect.catchTags({
        AcpUsageHistoryReadError: (error) =>
          Effect.succeed([
            { dir: sourcePath, status: "failed" as const, message: error.message, files: null },
          ]),
      }),
    );
  }),
};
