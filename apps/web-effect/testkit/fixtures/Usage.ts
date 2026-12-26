import { UsageSummary } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

// A month of Claude Code and Codex usage as the server's scan sums it; shared by the fake server
// and the memory usage API.

const totals = (uncached: number, cached: number, output: number) => ({
  uncachedInputTokens: uncached,
  cachedInputTokens: cached,
  cacheCreationTokens: 0,
  outputTokens: output,
  reasoningTokens: 0,
});

export const USAGE_SUMMARY = Schema.decodeSync(UsageSummary)({
  contractVersion: 6,
  readAt: "2026-11-26T12:00:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-10-28",
  untilDay: "2026-11-26",
  buckets: [
    {
      day: "2026-11-25",
      provider: "claude",
      model: "claude-opus-4-5",
      totals: totals(280_000, 640_000, 82_000),
      costUsd: 3.12,
      cacheSavingsUsd: 1.3,
      costSource: "modelPriced",
      records: 40,
      unpricedRecords: 0,
      sessions: 9,
    },
    {
      day: "2026-11-26",
      provider: "codex",
      model: "gpt-5.5",
      totals: totals(140_000, 320_000, 36_000),
      costUsd: 1.7,
      cacheSavingsUsd: 0.64,
      costSource: "modelPriced",
      records: 22,
      unpricedRecords: 0,
      sessions: 5,
    },
  ],
  sources: (["claude", "codex"] as const).map((provider) => ({
    fingerprint: {
      hostId: "memory-host",
      provider,
      resolvedHomePath: `/home/memory/.${provider}`,
      volumeId: "1:1",
    },
    status: "ok" as const,
    scannedFiles: 3,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: { claude: 9, codex: 5 }[provider],
    message: null,
  })),
  pricing: { status: "fresh", source: "memory", fetchedAt: null, knownModels: 2 },
  scanDurationMs: 12,
});
