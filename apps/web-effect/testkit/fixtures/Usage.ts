import { UsageSummary } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

type Bucket = (typeof UsageSummary.Encoded)["buckets"][number];

/** One model's usage on one day, at the memory host's rates; `overrides` replace fields. */
export const usageBucket = (
  overrides: Partial<Bucket> & Pick<Bucket, "day" | "provider" | "model">,
): Bucket => ({
  totals: {
    uncachedInputTokens: 280_000,
    cachedInputTokens: 640_000,
    cacheCreationTokens: 0,
    outputTokens: 82_000,
    reasoningTokens: 0,
  },
  costUsd: 3.12,
  cacheSavingsUsd: 1.3,
  costSource: "modelPriced",
  records: 40,
  unpricedRecords: 0,
  sessions: 9,
  ...overrides,
});

const decodeSummary = Schema.decodeSync(UsageSummary);

/** A usage summary over `sinceDay`..`untilDay` holding `buckets`, read from Claude and Codex. */
export const usageSummary = (input: {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly buckets: ReadonlyArray<Bucket>;
}) =>
  decodeSummary({
    contractVersion: 6,
    readAt: `${input.untilDay}T12:00:00.000Z`,
    timeZone: input.timeZone,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    buckets: [...input.buckets],
    sources: (["claude", "codex"] as const).map((provider) => ({
      fingerprint: {
        hostId: "fake-host",
        provider,
        resolvedHomePath: `/home/fake/.${provider}`,
        volumeId: "1:1",
      },
      status: "ok" as const,
      scannedFiles: 3,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 9,
      message: null,
    })),
    pricing: { status: "fresh", source: "fake", fetchedAt: null, knownModels: 2 },
    scanDurationMs: 12,
  });
